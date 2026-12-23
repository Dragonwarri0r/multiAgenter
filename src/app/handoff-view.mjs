// Retain safe views of historical cards even if the device integration was removed.
const withoutPath = ({path, nativeArtifactUri, ...entry}) => entry;
export function projectHandoff(task) {
  const data = task.androidHandoff;
  if (!data) return task;
  const {workspace, worktree, candidateCheckpoint, ...rest} = task;
  if (data.sourceId) {
    const qa = {...task.qa, runs:task.qa.runs.map(run => ({
      ...run, candidate:withoutPath(run.candidate), evidence:run.evidence.map(withoutPath),
      ...(run.native ? {native:withoutPath(run.native)} : {}),
    }))};
    return {...rest, qa, candidate:task.candidate && withoutPath(task.candidate), androidHandoff:{sourceId:data.sourceId}};
  }
  const {owner, ...projection} = data;
  if (rest.workflow?.team?.artifact?.workspace) {
    rest.workflow=structuredClone(rest.workflow);
    delete rest.workflow.team.artifact.workspace;
  }
  return {...rest, previousAttempts:task.previousAttempts?.map(({worktree, ...attempt}) => attempt), androidHandoff:projection};
}
