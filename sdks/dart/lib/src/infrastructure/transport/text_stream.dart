import 'dart:async';
import 'dart:convert';

/// The text of one response, as it arrives. [read] adds its bytes and
/// completes at its end; [abort] ends the connection, also while [read] waits
/// for bytes or for the answer.
Stream<String> textStream(
  Future<void> Function(void Function(List<int> bytes) add) read,
  void Function() abort,
) {
  final bytes = StreamController<List<int>>(onCancel: abort);
  bytes.onListen = () async {
    try {
      await read(bytes.add);
    } on Object catch (error) {
      bytes.addError(error);
    }
    abort();
    unawaited(bytes.close());
  };
  return bytes.stream.transform(const Utf8Decoder(allowMalformed: true));
}
