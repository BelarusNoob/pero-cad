type BandKind = 'slat' | 'beads' | 'flat-insert' | 'led';

/** A rigid group of consecutive slats shares the declared pitch. Other gaps can follow the photo. */
export function fitPartitionPhotoAxis(kinds: readonly BandKind[], centresPx: readonly number[], widths: readonly number[]) {
  if (kinds.length < 3 || centresPx.length !== kinds.length || widths.length !== kinds.length ||
      centresPx.some((value, i) => !Number.isFinite(value) || i > 0 && value - centresPx[i - 1] < .5)) return;
  const indices = kinds.flatMap((kind, i) => kind === 'slat' && kinds[i - 1] === 'slat' ? [i] : []);
  if (!indices.length || indices.length === kinds.length - 1) return;
  const first = centresPx[0], last = centresPx.at(-1)!, pixels = last - first;
  const ends = (widths[0] + widths.at(-1)!) / 2;
  const minRatio = Math.max(...widths.slice(1).map((width, i) => (width + widths[i] + .15) / 2 / (centresPx[i + 1] - centresPx[i])));
  const minWidthMm = ends + pixels * minRatio;
  const averagePitchPx = indices.reduce((total, i) => total + centresPx[i] - centresPx[i - 1], 0) / indices.length;
  const pitchAtWidth = (width: number) => (width - ends) / pixels * averagePitchPx;
  const widthAtPitch = (pitch: number) => ends + pixels * pitch / averagePitchPx;
  const slats = kinds.flatMap((kind, i) => kind === 'slat' ? [i] : []), left = slats[0], right = slats.at(-1)!;
  const runs: number[][] = [];
  for (const [index, kind] of kinds.entries()) {
    if (kind === 'slat' && kinds[index - 1] === 'slat') runs.at(-1)!.push(index);
    else runs.push([index]);
  }

  function fit(width: number, pitch: number) {
    if (!(width > ends && pitch > 0)) return;
    const factor = (width - ends) / pixels;
    const target = centresPx.map(value => widths[0] / 2 + (value - first) * factor);
    const centres = new Array<number>(kinds.length);
    for (const [i, run] of runs.entries()) {
      const start = i === 0 ? target[0] : i === runs.length - 1 ? target.at(-1)! - pitch * (run.length - 1) :
        run.reduce((total, index, ordinal) => total + target[index] - pitch * ordinal, 0) / run.length;
      run.forEach((index, ordinal) => { centres[index] = start + pitch * ordinal; });
    }
    const positions = centres.map((centre, i) => centre - widths[i] / 2);
    if (positions.some((value, i) => i > 0 && value < positions[i - 1] + widths[i - 1] - .0001)) return;
    const observedSpan = centresPx[right] - centresPx[left], builtSpan = centres[right] - centres[left];
    const maxError = Math.max(...centres.map((value, i) => Math.abs((value - centres[left]) / builtSpan -
      (centresPx[i] - centresPx[left]) / observedSpan)));
    return { positions, maxError };
  }

  return { fit, minWidthMm, pitchAtWidth, widthAtPitch };
}
