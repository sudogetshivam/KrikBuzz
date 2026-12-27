export function pluralize(count, singular, plural = `${singular}s`) {
  const n = Number(count) || 0;
  return `${n} ${n === 1 ? singular : plural}`;
}

export function runsText(count) {
  return pluralize(count, 'run');
}

export function ballsText(count) {
  return pluralize(count, 'ball');
}
