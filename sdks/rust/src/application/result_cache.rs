//! Keeps the results of fw-server in memory (`spec/result-cache.md`). It
//! stands between the runtime and the remote adapter.
//!
//! With a refresh interval of zero, the default, each read is still one
//! call, and the cache only gives the last known result when a call fails.
//!
//! Locking: one `Mutex` guards all state. It is never held during a call to
//! fw-server or while code of the customer runs. A thread that panics does
//! not stop the reads of the others.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use serde_json::Map;

use crate::domain::context::EvaluationContext;
use crate::domain::decision::reason;
use crate::domain::errors::{ErrorKind, FireweaveError};
use crate::domain::result_options::{ResultLimits, SHORTEST_REFRESH};
use crate::domain::types::JsonValue;

use super::ports::{FlagResolution, TargetResults};

/// What fw-server said in one answer.
#[derive(Debug, Clone, Default)]
pub(crate) struct Answer {
    /// By control point; a `None` result does not exist. `None` for all of
    /// it: the answer has no list of decisions.
    pub(crate) decisions: Option<Vec<(String, Option<Arc<FlagResolution>>)>>,
    pub(crate) quota_limited: bool,
}

/// What a call without results says (RC-11 to RC-15). `FireweaveError` has
/// only public fields, so a customer can write it as a literal: this fact
/// stands beside it, not in it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Failure {
    /// Nothing was asked, so this says nothing about fw-server.
    NoCall,
    /// No status came back: this is about the server.
    NoAnswer,
    /// A status came back and no usable result: this is about the control point.
    BadAnswer,
    /// A 400: this is about one bad target.
    BadTarget,
    /// A 401.
    Unauthorized,
}

#[derive(Debug, Clone)]
pub(crate) struct CallError {
    pub(crate) error: FireweaveError,
    pub(crate) failure: Failure,
}

impl CallError {
    pub(crate) fn new(failure: Failure, error: FireweaveError) -> Self {
        CallError { error, failure }
    }
}

/// One evaluate call: for one control point, or for all of the target.
pub(crate) trait EvaluateCall: Send + Sync {
    fn evaluate(
        &self,
        control_point_key: Option<&str>,
        context: &EvaluationContext,
    ) -> Result<Answer, CallError>;
}

pub(crate) type Now = Arc<dyn Fn() -> Instant + Send + Sync>;

/// The list of `for_target`, beside the control points of a target. No valid
/// control point key is empty.
const ALL: &str = "";
/// The server, beside the control points in the state of the waits. No valid
/// control point key has a control character.
const SERVER: &str = "\0";

#[derive(Clone)]
enum Kept {
    /// `None`: the control point does not exist. Shared, so a read copies it
    /// after it gave the lock back.
    Result(Option<Arc<FlagResolution>>),
    /// The control points that the last answer for all of them had.
    List(Vec<String>),
}

struct Entry {
    kept: Kept,
    /// When the answer arrived.
    at: Instant,
    /// The number of the call that brought it.
    call: u64,
    /// Its place in `State::order`.
    order: u64,
    size: usize,
}

/// Reads give last known results without a call until `at` is 30 seconds ago
/// (RC-15).
#[derive(Clone)]
struct Wait {
    at: Instant,
    /// A later stream message ends it.
    since: u64,
    error: FireweaveError,
    /// The target whose read asks fw-server while the others wait again.
    asks: Option<Arc<str>>,
}

#[derive(Default)]
struct Target {
    entries: HashMap<String, Entry>,
    /// By control point or `SERVER`: the wait of this one target. It stays
    /// when it is over, until a success: its last call failed.
    waits: HashMap<String, Wait>,
}

#[derive(Default)]
struct State {
    /// By target with its attributes and groups: also the index for
    /// `for_target` (RC-31). A target without an entry is not here.
    targets: HashMap<Arc<str>, Target>,
    /// The result that was not refreshed for the longest time is first.
    order: BTreeMap<u64, (Arc<str>, String)>,
    bytes: usize,
    /// Numbers calls, answers, stream messages and deletions in one order.
    counter: u64,
    /// The last message for one key, for all keys, and for anything.
    changed: HashMap<String, u64>,
    changed_all: u64,
    changed_any: u64,
    cleared: u64,
    /// By control point, `ALL` or `SERVER`: a first failure and no success
    /// since. `Some`: the wait of all targets, after the first failure of a
    /// second target.
    outages: HashMap<String, Option<Wait>>,
    open_calls: HashMap<(Arc<str>, String), (u64, Arc<Shared>)>,
}

type Outcome = Arc<Result<Answer, CallError>>;

/// The outcome of one call, for each read that waits for it.
#[derive(Default)]
struct Shared {
    outcome: Mutex<Option<Outcome>>,
    done: Condvar,
}

impl Shared {
    fn end(&self, outcome: &Outcome) {
        *unpoisoned(self.outcome.lock()) = Some(Arc::clone(outcome));
        self.done.notify_all();
    }

    fn wait(&self) -> Outcome {
        let mut outcome = unpoisoned(self.outcome.lock());
        loop {
            if let Some(outcome) = &*outcome {
                return Arc::clone(outcome);
            }
            outcome = unpoisoned(self.done.wait(outcome));
        }
    }
}

/// No read may panic because another thread did.
fn unpoisoned<T>(result: Result<T, PoisonError<T>>) -> T {
    result.unwrap_or_else(PoisonError::into_inner)
}

pub(crate) struct ResultCache {
    calls: Arc<dyn EvaluateCall>,
    limits: ResultLimits,
    now: Now,
    /// Told about each failed call, outside the lock.
    on_failed_call: OnceLock<fn(ErrorKind)>,
    state: Mutex<State>,
}

impl ResultCache {
    pub(crate) fn new(calls: Arc<dyn EvaluateCall>, limits: ResultLimits, now: Now) -> Self {
        ResultCache {
            calls,
            limits,
            now,
            on_failed_call: OnceLock::new(),
            state: Mutex::default(),
        }
    }

    pub(crate) fn on_failed_call(&self, observer: fn(ErrorKind)) {
        let _ = self.on_failed_call.set(observer);
    }

    pub(crate) fn resolve(
        &self,
        key: &str,
        context: &EvaluationContext,
    ) -> Result<FlagResolution, FireweaveError> {
        let target = target_id(context);
        let mut st = self.lock();
        let changed = st
            .changed_all
            .max(st.changed.get(key).copied().unwrap_or(0));
        if let Some(entry) = st.entry(&target, key) {
            if self.is_new(entry, changed) {
                let kept = entry.kept.clone();
                drop(st);
                return kept.result();
            }
            if let Some(error) = self.waiting(&mut st, &target, key) {
                return self.last_known(&mut st, &target, key, &error);
            }
        }
        match &*self.ask(st, &target, key, changed, context) {
            Ok(answer) => {
                let decision = answer.decisions.iter().flatten().find(|(k, _)| k == key);
                Kept::Result(decision.and_then(|(_, result)| result.clone())).result()
            }
            Err(CallError { error, failure }) => match failure {
                Failure::NoAnswer | Failure::BadAnswer => {
                    self.last_known(&mut self.lock(), &target, key, error)
                }
                _ => Err(error.clone()),
            },
        }
    }

    /// All control points of one target. The list of their keys is one more
    /// entry, `ALL`.
    pub(crate) fn resolve_all(&self, context: &EvaluationContext) -> TargetResults {
        let target = target_id(context);
        let mut st = self.lock();
        let changed = st.changed_any;
        if let Some(list) = st.entry(&target, ALL) {
            if self.is_new(list, changed) {
                if let Some(listed) = st.listed(&target, list) {
                    drop(st);
                    let mut all = TargetResults::failed(FireweaveError::flag_not_found(false));
                    let results = listed.into_iter().map(|(key, kept)| (key, kept.result()));
                    all.results.extend(results);
                    return all;
                }
            }
            if let Some(error) = self.waiting(&mut st, &target, ALL) {
                return self.all_last_known(&mut st, &target, &error);
            }
        }
        let outcome = self.ask(st, &target, ALL, changed, context);
        let answer = match &*outcome {
            Ok(answer) => answer,
            Err(CallError { error, failure }) => {
                return match failure {
                    Failure::NoAnswer | Failure::BadAnswer => {
                        self.all_last_known(&mut self.lock(), &target, error)
                    }
                    _ => TargetResults::failed(error.clone()),
                }
            }
        };
        let mut all = if answer.quota_limited {
            let error = FireweaveError::flag_not_found(true);
            self.all_last_known(&mut self.lock(), &target, &error)
        } else {
            TargetResults::failed(FireweaveError::flag_not_found(false))
        };
        for (key, result) in answer.said() {
            all.results
                .insert(key.clone(), Kept::Result(result.clone()).result());
        }
        all
    }

    /// A stream message: these results, or all, are not new any more.
    pub(crate) fn invalidate(&self, keys: Option<Vec<String>>) {
        let mut st = self.lock();
        let number = st.next();
        st.changed_any = number; // fw-server is there again: this also ends each own wait
        st.outages.clear();
        match keys {
            None => {
                st.changed_all = number;
                st.changed.clear();
            }
            Some(keys) => st.changed.extend(keys.into_iter().map(|key| (key, number))),
        }
    }

    /// RC-12: after a 401 no result may stay, also not one that is still on
    /// its way.
    pub(crate) fn clear(&self) {
        self.lock().clear();
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        unpoisoned(self.state.lock())
    }

    fn age(&self, at: Instant) -> Duration {
        (self.now)().saturating_duration_since(at)
    }

    fn is_new(&self, entry: &Entry, changed: u64) -> bool {
        entry.call > changed && self.age(entry.at) < self.limits.refresh_interval
    }

    fn is_active(&self, st: &State, wait: &Wait) -> bool {
        wait.since > st.changed_any && self.age(wait.at) < SHORTEST_REFRESH
    }

    /// RC-15: the error behind a wait for the server or for this control
    /// point, of all targets or of this one. When a wait is over with no
    /// success, this read asks fw-server, and the wait starts again for the
    /// others: they do not all hang on a server that is still down.
    fn waiting(&self, st: &mut State, target: &Arc<str>, key: &str) -> Option<FireweaveError> {
        if self.limits.refresh_interval.is_zero() {
            return None;
        }
        for place in [SERVER, key] {
            let waits = [
                st.outages.get(place).and_then(Option::as_ref),
                st.own_wait(target, place),
            ];
            if let Some(wait) = waits.into_iter().flatten().find(|w| self.is_active(st, w)) {
                return Some(wait.error.clone());
            }
        }
        for place in [SERVER, key] {
            let (at, since) = ((self.now)(), st.next());
            let own = st
                .targets
                .get_mut(target)
                .and_then(|t| t.waits.get_mut(place));
            // A target that failed itself asks only for itself: it is no proof for the others.
            if let Some(own) = own {
                (own.at, own.since) = (at, since);
            } else if let Some(Some(all)) = st.outages.get_mut(place) {
                (all.at, all.since) = (at, since);
                all.asks = Some(Arc::clone(target));
            }
        }
        None
    }

    /// The outcome of a call that this read makes, or shares (RC-16). The
    /// read that makes the call also records its outcome.
    fn ask(
        &self,
        mut st: MutexGuard<'_, State>,
        target: &Arc<str>,
        key: &str,
        changed: u64,
        context: &EvaluationContext,
    ) -> Outcome {
        let id = (Arc::clone(target), key.to_string());
        if let Some((call, shared)) = st.open_calls.get(&id) {
            if *call > changed {
                let shared = Arc::clone(shared);
                drop(st);
                return shared.wait();
            }
        }
        let call = st.next();
        let shared = Arc::new(Shared::default());
        if !self.limits.refresh_interval.is_zero() {
            st.open_calls
                .insert(id.clone(), (call, Arc::clone(&shared)));
        }
        drop(st);

        // The other reads wait for this call, so a panic must end it too.
        let asked = catch_unwind(AssertUnwindSafe(|| {
            self.calls.evaluate((key != ALL).then_some(key), context)
        }));
        let outcome = asked
            .unwrap_or_else(|_| {
                let error = FireweaveError::new(ErrorKind::Internal);
                Err(CallError::new(Failure::BadAnswer, error))
            })
            .and_then(|answer| answer.checked(key));
        let mut st = self.lock();
        match &outcome {
            Ok(answer) => self.answered(&mut st, target, key, answer, call),
            Err(failed) => self.failed(&mut st, target, key, failed),
        }
        if st
            .open_calls
            .get(&id)
            .is_some_and(|(open, _)| *open == call)
        {
            st.open_calls.remove(&id);
        }
        drop(st);
        let outcome = Arc::new(outcome);
        shared.end(&outcome);
        if let (Err(failed), Some(observer)) = (&*outcome, self.on_failed_call.get()) {
            observer(failed.error.kind);
        }
        outcome
    }

    fn answered(&self, st: &mut State, target: &Arc<str>, key: &str, answer: &Answer, call: u64) {
        let said: Vec<_> = answer.said().collect();
        if key == ALL && answer.quota_limited {
            let error = FireweaveError::flag_not_found(true);
            self.failed(st, target, key, &CallError::new(Failure::BadAnswer, error));
        } else {
            st.good(target, SERVER);
            st.good(target, key);
        }
        if key == ALL && !answer.quota_limited {
            let names: HashSet<&String> = said.iter().map(|(k, _)| k).collect();
            let removed: Vec<String> = st
                .keys_of(target)
                .filter(|(k, entry)| entry.call < call && !names.contains(k))
                .map(|(k, _)| k.clone())
                .collect();
            for gone in removed {
                st.remove(target, &gone);
            }
            let list = said.iter().map(|(k, _)| k.clone()).collect();
            self.keep(st, target, ALL, Kept::List(list), call);
        }
        for (k, result) in said {
            self.keep(st, target, k, Kept::Result(result.clone()), call);
        }
    }

    /// Notes a failed call for the waits (RC-15). No answer is about the
    /// server, any other failure about the control point. There the target
    /// waits alone. When it is the second target that fails for the first
    /// time with no success in between, it is an outage and all targets wait.
    fn failed(&self, st: &mut State, target: &Arc<str>, key: &str, failed: &CallError) {
        let failure = failed.failure;
        if failure == Failure::Unauthorized {
            return st.clear();
        }
        // An answer, also a bad one, says that the server is there.
        if matches!(failure, Failure::BadAnswer | Failure::BadTarget) {
            st.good(target, SERVER);
        }
        if self.limits.refresh_interval.is_zero() || st.entry(target, key).is_none() {
            return;
        }
        let wait = Wait {
            at: (self.now)(),
            since: st.next(),
            error: failed.error.clone(),
            asks: None,
        };
        let place = if failure == Failure::NoAnswer {
            SERVER
        } else {
            key
        };
        for p in [SERVER, key] {
            // The read that asked for all had no success, however it ended: it must not ask first again.
            let all = st.outages.get(p).and_then(Option::as_ref);
            let asks = all.is_some_and(|all| all.asks.as_ref() == Some(target));
            if asks && st.own_wait(target, p).is_none() {
                st.start_own_wait(target, p, &wait);
            }
        }
        if matches!(failure, Failure::NoCall | Failure::BadTarget) {
            return;
        }
        // Calls that were on their way when the wait began say nothing new.
        let all = st.outages.get(place).and_then(Option::as_ref);
        if [all, st.own_wait(target, place)]
            .into_iter()
            .flatten()
            .any(|wait| self.is_active(st, wait))
        {
            return;
        }
        let second = st.outages.contains_key(place);
        st.outages
            .insert(place.to_string(), second.then(|| wait.clone()));
        st.start_own_wait(target, place, &wait);
    }

    fn keep(&self, st: &mut State, target: &Arc<str>, key: &str, kept: Kept, call: u64) {
        let is_later = st.entry(target, key).is_some_and(|entry| entry.call > call);
        if call < st.cleared || is_later {
            return;
        }
        let size = target.len() + key.len() + kept.size();
        let order = st.next();
        let entry = Entry {
            kept,
            at: (self.now)(),
            call,
            order,
            size,
        };
        let entries = &mut st.targets.entry(Arc::clone(target)).or_default().entries;
        if let Some(previous) = entries.insert(key.to_string(), entry) {
            st.order.remove(&previous.order);
            st.bytes -= previous.size;
        }
        st.order
            .insert(order, (Arc::clone(target), key.to_string()));
        st.bytes += size;
        if size > self.limits.max_bytes {
            return st.remove(target, key);
        }
        while st.order.len() > self.limits.max_entries || st.bytes > self.limits.max_bytes {
            let Some((target, key)) = st.order.values().next().cloned() else {
                break;
            };
            st.remove(&target, &key);
        }
    }

    fn last_known(
        &self,
        st: &mut State,
        target: &Arc<str>,
        key: &str,
        error: &FireweaveError,
    ) -> Result<FlagResolution, FireweaveError> {
        let Some(entry) = st.entry(target, key) else {
            return Err(error.clone());
        };
        let Kept::Result(Some(result)) = &entry.kept else {
            return Err(error.clone());
        };
        let max_age = self.limits.max_age_for.get(key);
        if self.age(entry.at) >= *max_age.unwrap_or(&self.limits.max_age) {
            st.remove(target, key);
            return Err(FireweaveError {
                message: format!("{}; the last known result is too old", error.message),
                ..error.clone()
            });
        }
        Ok(FlagResolution {
            fireweave_reason: Some(reason::STALE.to_string()),
            from_cache: true,
            ..FlagResolution::clone(result)
        })
    }

    fn all_last_known(
        &self,
        st: &mut State,
        target: &Arc<str>,
        error: &FireweaveError,
    ) -> TargetResults {
        let mut all = TargetResults::failed(error.clone());
        let keys: Vec<String> = st.keys_of(target).map(|(key, _)| key.clone()).collect();
        for key in keys {
            let result = self.last_known(st, target, &key, error);
            all.results.insert(key, result);
        }
        all
    }
}

impl Answer {
    /// The decisions that say something: "does not exist" says nothing when
    /// the quota was reached before the evaluation (RC-11).
    fn said(&self) -> impl Iterator<Item = &(String, Option<Arc<FlagResolution>>)> {
        let quota_limited = self.quota_limited;
        self.decisions
            .iter()
            .flatten()
            .filter(move |(_, result)| result.is_some() || !quota_limited)
    }

    /// RC-11: an answer that says nothing about what was asked is a failed
    /// call, with the error that such an answer gives in 3.1.
    fn checked(self, key: &str) -> Result<Answer, CallError> {
        let error = if key != ALL && !self.said().any(|(k, _)| k == key) {
            FireweaveError::flag_not_found(self.quota_limited)
        } else if self.decisions.is_none() {
            FireweaveError::new(ErrorKind::MalformedResponse)
        } else {
            return Ok(self);
        };
        Err(CallError::new(Failure::BadAnswer, error))
    }
}

impl Kept {
    fn result(&self) -> Result<FlagResolution, FireweaveError> {
        match self {
            Kept::Result(Some(result)) => Ok(FlagResolution::clone(result)),
            _ => Err(FireweaveError::flag_not_found(false)),
        }
    }

    /// About the length as JSON (RC-22).
    fn size(&self) -> usize {
        match self {
            Kept::List(keys) => keys.iter().map(|key| key.len() + 3).sum(),
            Kept::Result(None) => 0,
            Kept::Result(Some(result)) => {
                let text = |t: &Option<String>| t.as_ref().map_or(0, String::len);
                result.value.to_string().len()
                    + result.payload.as_ref().map_or(0, |p| p.to_string().len())
                    + text(&result.variant)
                    + text(&result.fireweave_reason)
                    + text(&result.reason_code)
            }
        }
    }
}

impl State {
    fn next(&mut self) -> u64 {
        self.counter += 1;
        self.counter
    }

    fn entry(&self, target: &Arc<str>, key: &str) -> Option<&Entry> {
        self.targets.get(target)?.entries.get(key)
    }

    fn own_wait(&self, target: &Arc<str>, place: &str) -> Option<&Wait> {
        self.targets.get(target)?.waits.get(place)
    }

    fn start_own_wait(&mut self, target: &Arc<str>, place: &str, wait: &Wait) {
        if let Some(target) = self.targets.get_mut(target) {
            target.waits.insert(place.to_string(), wait.clone());
        }
    }

    /// The control points of a target in the cache, without its list.
    fn keys_of(&self, target: &Arc<str>) -> impl Iterator<Item = (&String, &Entry)> {
        let entries = self.targets.get(target).into_iter();
        entries
            .flat_map(|t| &t.entries)
            .filter(|(key, _)| *key != ALL)
    }

    /// A success or, for `SERVER`, any answer. Other targets that failed go
    /// on waiting alone.
    fn good(&mut self, target: &Arc<str>, place: &str) {
        self.outages.remove(place);
        if let Some(target) = self.targets.get_mut(target) {
            target.waits.remove(place);
        }
    }

    fn remove(&mut self, target: &Arc<str>, key: &str) {
        let Some(of_target) = self.targets.get_mut(target) else {
            return;
        };
        let Some(entry) = of_target.entries.remove(key) else {
            return;
        };
        of_target.waits.remove(key);
        if of_target.entries.is_empty() {
            self.targets.remove(target);
        }
        self.order.remove(&entry.order);
        self.bytes -= entry.size;
    }

    fn clear(&mut self) {
        self.targets.clear();
        self.order.clear();
        self.outages.clear();
        self.bytes = 0;
        self.cleared = self.next();
    }

    /// The results that `list` names; `None` when one of them was evicted.
    fn listed(&self, target: &Arc<str>, list: &Entry) -> Option<Vec<(String, Kept)>> {
        let Kept::List(keys) = &list.kept else {
            return None;
        };
        let entries = &self.targets.get(target)?.entries;
        keys.iter()
            .map(|key| Some((key.clone(), entries.get(key)?.kept.clone())))
            .collect()
    }
}

/// The target with its attributes and groups.
fn target_id(context: &EvaluationContext) -> Arc<str> {
    let mut id = JsonValue::from(context.targeting_key.clone()).to_string();
    write_sorted(&context.attributes, &mut id);
    id.into()
}

/// Like JSON, with the keys sorted at each level. A `Map` does that by itself
/// only while no crate of the app turns on `serde_json/preserve_order`.
fn write_sorted(object: &Map<String, JsonValue>, out: &mut String) {
    let mut fields: Vec<_> = object.iter().collect();
    fields.sort_unstable_by_key(|(key, _)| *key);
    out.push('{');
    for (key, value) in fields {
        out.push_str(&JsonValue::from(key.as_str()).to_string());
        out.push(':');
        write_value(value, out);
    }
    out.push('}');
}

fn write_value(value: &JsonValue, out: &mut String) {
    match value {
        JsonValue::Object(object) => write_sorted(object, out),
        JsonValue::Array(items) => {
            out.push('[');
            items.iter().for_each(|item| write_value(item, out));
            out.push(']');
        }
        plain => out.push_str(&plain.to_string()),
    }
    out.push(',');
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::result_options::{CacheOptions, ResultOptions};
    use std::sync::mpsc::{channel, Receiver, Sender};
    use std::thread::{self, JoinHandle};

    type Reply = Box<dyn FnOnce() -> Result<Answer, CallError> + Send>;

    /// fw-server whose calls the test answers by hand, in any order.
    struct ByHand(Mutex<Sender<(Option<String>, Sender<Reply>)>>);

    impl EvaluateCall for ByHand {
        fn evaluate(
            &self,
            key: Option<&str>,
            _context: &EvaluationContext,
        ) -> Result<Answer, CallError> {
            let (reply, answer) = channel();
            let call = (key.map(str::to_string), reply);
            self.0.lock().unwrap().send(call).unwrap();
            let reply: Reply = answer.recv().unwrap();
            reply()
        }
    }

    struct Test {
        cache: Arc<ResultCache>,
        calls: Receiver<(Option<String>, Sender<Reply>)>,
        now: Arc<Mutex<Instant>>,
    }

    type Read = JoinHandle<Result<FlagResolution, FireweaveError>>;

    fn user(n: u32) -> EvaluationContext {
        EvaluationContext::new().with_targeting_key(format!("u-{n}"))
    }

    fn found(key: &str, value: &str) -> Reply {
        let result = FlagResolution {
            value: JsonValue::from(value),
            ..Default::default()
        };
        let decisions = Some(vec![(key.to_string(), Some(Arc::new(result)))]);
        Box::new(move || {
            Ok(Answer {
                decisions,
                quota_limited: false,
            })
        })
    }

    fn fails(failure: Failure, kind: ErrorKind) -> Reply {
        Box::new(move || Err(CallError::new(failure, FireweaveError::new(kind))))
    }

    fn no_answer() -> Reply {
        fails(Failure::NoAnswer, ErrorKind::Network)
    }

    impl Test {
        fn new(options: ResultOptions) -> Self {
            let (sender, calls) = channel();
            let now = Arc::new(Mutex::new(Instant::now()));
            let clock = Arc::clone(&now);
            let cache = ResultCache::new(
                Arc::new(ByHand(Mutex::new(sender))),
                options.limits().unwrap(),
                Arc::new(move || *clock.lock().unwrap()),
            );
            Test {
                cache: Arc::new(cache),
                calls,
                now,
            }
        }

        fn thirty_seconds() -> Self {
            Test::new(ResultOptions::default().with_refresh_interval(SHORTEST_REFRESH))
        }

        fn read(&self, key: &str, n: u32) -> Read {
            let (cache, key) = (Arc::clone(&self.cache), key.to_string());
            thread::spawn(move || cache.resolve(&key, &user(n)))
        }

        /// Starts a read that makes a call.
        fn asks(&self, key: &str, n: u32) -> (Read, Sender<Reply>) {
            let read = self.read(key, n);
            let (_, reply) = self.calls.recv().unwrap();
            (read, reply)
        }

        fn read_with(&self, key: &str, n: u32, reply: Reply) -> Result<String, ErrorKind> {
            let (read, call) = self.asks(key, n);
            call.send(reply).unwrap();
            value(read)
        }

        fn wait_30_seconds(&self) {
            *self.now.lock().unwrap() += SHORTEST_REFRESH;
        }

        /// The outages, and the own waits of all targets.
        fn waits(&self) -> (usize, usize) {
            let st = self.cache.lock();
            let own = st.targets.values().map(|target| target.waits.len());
            (st.outages.len(), own.sum())
        }

        fn no_call(&self) -> bool {
            self.calls.try_recv().is_err()
        }
    }

    /// The value; a last known one with `(stale)`.
    fn value(read: Read) -> Result<String, ErrorKind> {
        let result = read.join().unwrap().map_err(|error| error.kind)?;
        let stale = if result.from_cache { " (stale)" } else { "" };
        Ok(format!("{}{stale}", result.value.as_str().unwrap()))
    }

    #[test]
    fn an_answer_never_replaces_the_result_of_a_later_call() {
        let t = Test::new(ResultOptions::default());
        let (first, first_call) = t.asks("a", 1);
        let (second, second_call) = t.asks("a", 1);
        second_call.send(found("a", "new")).unwrap();
        assert_eq!(value(second).unwrap(), "new");
        first_call.send(found("a", "old")).unwrap();
        assert_eq!(value(first).unwrap(), "old");
        assert_eq!(t.read_with("a", 1, no_answer()).unwrap(), "new (stale)");
    }

    #[test]
    fn a_read_does_not_join_a_call_from_before_a_message() {
        let t = Test::thirty_seconds();
        let (early, early_call) = t.asks("a", 1);
        t.cache.invalidate(Some(vec!["a".to_string()]));
        let (later, later_call) = t.asks("a", 1);
        early_call.send(found("a", "old")).unwrap();
        assert_eq!(value(early).unwrap(), "old");
        // The late answer is there now, and it is not a new result.
        let joins = t.read("a", 1);
        later_call.send(found("a", "new")).unwrap();
        assert_eq!(value(later).unwrap(), "new");
        assert_eq!(value(joins).unwrap(), "new");
        assert!(t.no_call());
    }

    #[test]
    fn an_answer_of_a_call_from_before_a_401_is_not_kept() {
        let t = Test::thirty_seconds();
        let (early, early_call) = t.asks("a", 1);
        t.cache.clear();
        early_call.send(found("a", "old")).unwrap();
        assert_eq!(value(early).unwrap(), "old");
        assert_eq!(t.read_with("a", 1, no_answer()), Err(ErrorKind::Network));
    }

    #[test]
    fn after_a_wait_one_read_asks_and_the_other_gets_the_last_known_result_at_once() {
        let t = Test::thirty_seconds();
        t.read_with("a", 1, found("a", "x")).unwrap();
        t.wait_30_seconds();
        assert_eq!(t.read_with("a", 1, no_answer()).unwrap(), "x (stale)");
        t.wait_30_seconds();
        let (asks, call) = t.asks("a", 1);
        assert_eq!(value(t.read("a", 1)).unwrap(), "x (stale)");
        assert!(t.no_call());
        call.send(found("a", "new")).unwrap();
        assert_eq!(value(asks).unwrap(), "new");
    }

    #[test]
    fn the_state_of_a_wait_is_there_only_while_a_call_has_no_success() {
        let options = ResultOptions::default()
            .with_refresh_interval(SHORTEST_REFRESH)
            .with_cache(CacheOptions::default().with_max_entries(3));
        let t = Test::new(options);
        for n in 1..=3 {
            t.read_with("a", n, found("a", "x")).unwrap();
        }
        t.wait_30_seconds();
        for n in 1..=2 {
            t.read_with("a", n, no_answer()).unwrap();
        }
        assert_eq!(t.waits(), (1, 2));
        t.wait_30_seconds();
        let (asks, call) = t.asks("a", 3);
        for n in 4..=6 {
            assert!(t.read_with("a", n, no_answer()).is_err());
        }
        assert_eq!(t.waits(), (1, 2), "targets without a result leave nothing");
        for n in 4..=6 {
            t.read_with("a", n, found("a", "x")).unwrap();
        }
        assert_eq!(t.waits(), (0, 0), "a success; u-1 to u-3 are evicted");
        call.send(no_answer()).unwrap();
        assert_eq!(value(asks), Err(ErrorKind::Network));
        assert_eq!(t.waits(), (0, 0), "an evicted result leaves nothing");

        t.wait_30_seconds();
        t.read_with("a", 4, no_answer()).unwrap();
        assert_eq!(t.waits(), (1, 1));
        t.read_with(
            "a",
            5,
            fails(Failure::Unauthorized, ErrorKind::Authentication),
        )
        .unwrap_err();
        assert_eq!(t.waits(), (0, 0), "a 401 deletes everything");
        let st = t.cache.lock();
        assert_eq!((st.targets.len(), st.order.len(), st.bytes), (0, 0, 0));
    }

    #[test]
    fn a_400_starts_no_wait_and_ends_the_one_of_the_server() {
        let t = Test::thirty_seconds();
        let bad_target = || fails(Failure::BadTarget, ErrorKind::BackendUnavailable);
        for n in 1..=3 {
            t.read_with("a", n, found("a", "x")).unwrap();
        }
        t.wait_30_seconds();
        t.read_with("a", 1, bad_target()).unwrap_err();
        assert_eq!(t.waits(), (0, 0));
        t.read_with("a", 1, no_answer()).unwrap();
        t.read_with("a", 2, no_answer()).unwrap();
        assert_eq!(value(t.read("a", 3)).unwrap(), "x (stale)", "all wait");
        // A target without a result asks. Its 400 says that the server is there.
        t.read_with("a", 4, bad_target()).unwrap_err();
        assert_eq!(t.read_with("a", 3, found("a", "new")).unwrap(), "new");
    }

    #[test]
    fn a_message_and_an_eviction_end_the_state_of_a_wait() {
        let options = ResultOptions::default()
            .with_refresh_interval(SHORTEST_REFRESH)
            .with_cache(CacheOptions::default().with_max_entries(2));
        let t = Test::new(options);
        t.read_with("a", 1, found("a", "x")).unwrap();
        t.read_with("b", 1, found("b", "y")).unwrap();
        t.wait_30_seconds();
        t.read_with("a", 1, fails(Failure::BadAnswer, ErrorKind::RateLimited))
            .unwrap();
        assert_eq!(t.waits(), (1, 1));
        t.cache.invalidate(None);
        assert_eq!(t.waits().0, 0);
        t.read_with("c", 1, found("c", "z")).unwrap();
        assert_eq!(t.waits(), (0, 0), "a is evicted, b is still there");
    }

    #[test]
    fn a_panic_during_a_call_ends_it_for_each_read_and_poisons_nothing() {
        let t = Test::thirty_seconds();
        t.read_with("a", 1, found("a", "x")).unwrap();
        t.wait_30_seconds();
        let (asks, call) = t.asks("a", 1);
        let joins = t.read("a", 1);
        call.send(Box::new(|| panic!("a bug in a call"))).unwrap();
        assert_eq!(value(asks).unwrap(), "x (stale)");
        assert_eq!(value(joins).unwrap(), "x (stale)");

        // A thread that dies with the lock.
        let cache = Arc::clone(&t.cache);
        let died = thread::spawn(move || {
            let _st = cache.lock();
            panic!("a bug under the lock");
        });
        assert!(died.join().is_err());
        assert_eq!(value(t.read("a", 1)).unwrap(), "x (stale)");
        assert_eq!(t.read_with("b", 1, found("b", "y")).unwrap(), "y");
    }

    #[test]
    fn many_threads_keep_the_books_right() {
        struct Now;
        impl EvaluateCall for Now {
            fn evaluate(
                &self,
                key: Option<&str>,
                context: &EvaluationContext,
            ) -> Result<Answer, CallError> {
                let n = context.targeting_key.as_ref().map_or(0, String::len);
                match (key, n) {
                    (Some(key), 3) => found(key, "x")(),
                    (Some(_), _) => no_answer()(),
                    (None, _) => found("a", "x")(),
                }
            }
        }
        let options = ResultOptions::default()
            .with_refresh_interval(SHORTEST_REFRESH)
            .with_cache(CacheOptions::default().with_max_entries(20));
        let cache = ResultCache::new(
            Arc::new(Now),
            options.limits().unwrap(),
            Arc::new(Instant::now),
        );
        thread::scope(|scope| {
            for thread in 0..16u32 {
                let cache = &cache;
                scope.spawn(move || {
                    for n in 0..2_000u32 {
                        let target = user((n * 7 + thread) % 14);
                        match (n + thread) % 40 {
                            0 => cache.invalidate(Some(vec!["a".to_string()])),
                            1 => cache.invalidate(None),
                            2 => cache.clear(),
                            3..=9 => drop(cache.resolve_all(&target)),
                            m => drop(cache.resolve(["a", "b", "c"][m as usize % 3], &target)),
                        }
                    }
                });
            }
        });
        let st = cache.lock();
        let entries = || {
            st.targets
                .values()
                .flat_map(|target| target.entries.values())
        };
        assert_eq!(entries().count(), st.order.len());
        assert_eq!(entries().map(|entry| entry.size).sum::<usize>(), st.bytes);
        assert!(st.order.len() <= 20);
        assert!(st.targets.values().all(|target| !target.entries.is_empty()));
        assert!(st.open_calls.is_empty());
    }
}
