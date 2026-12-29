// TypeScript with module commonjs + moduleResolution node10, which ignores "exports".
import { start, fw, type ControlPoints, type FireweaveStart } from '@fireweaveai/server-sdk-cjs/start';
import { isFireweaveError, type FireweaveErrorKind } from '@fireweaveai/server-sdk-cjs';
import '@fireweaveai/server-sdk-cjs/register';

const kind: FireweaveErrorKind = 'Configuration';
export const used = [start, fw, isFireweaveError, kind];

// A fake that a customer wrote by hand for 3.1 must still compile.
const details = async () => ({ controlPointKey: 'k', value: true, reason: 'STATIC' as const, metadata: {} });
const fake: ControlPoints = {
  evaluate: details,
  getBooleanValue: async (_key, value) => value,
  getStringValue: async (_key, value) => value,
  getNumberValue: async (_key, value) => value,
  getObjectValue: async (_key, value) => value,
  getBooleanDetails: details,
  getStringDetails: details,
  getNumberDetails: details,
  getObjectDetails: details,
};
export const fakeStart: FireweaveStart = {
  controlPoints: fake,
  identify: async () => ({ ok: true }),
  instanceKey: () => 'i',
  status: () => fw.status(),
  client: () => fw.client(),
  shutdown: async () => undefined,
};
export const target = fw.controlPoints.forTarget({ targetingKey: 'u' });
