import { afterCandidate } from './contract.mjs';
import { deviceVerification } from '../src/app/optional.mjs';

export const verifyRun = (...args) => deviceVerification().verifyRun(...args);
export const replayFrameAverage = (...args) => deviceVerification().replayFrameAverage(...args);

export function candidateChanges(task,candidate) {
  const changes=afterCandidate(task,candidate);
  if (task.androidHandoff) {
    if (!task.candidateCheckpoint || !/^[0-9a-f]{40}$/.test(candidate?.commit) || candidate.commit===task.baseline)
      throw new Error('开发交接需要经过自测并固定的候选提交断点。');
    changes.androidHandoff={...task.androidHandoff,stage:'build'};
  }
  return changes;
}
