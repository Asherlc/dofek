const initialView = document.body.dataset.view || 'estimate';
const initialWeek = Number(document.body.dataset.week || 12);
const initialBlock = Number(document.body.dataset.block || 8);
document.body.insertAdjacentHTML('afterbegin', `<main>
  <header data-dc-id="exercise">
    <div><h1 data-dc-id="exercise-title">Barbell bench press</h1><p class="muted">12 weeks · Load in lb</p></div>
    <span class="tag">Sample data</span>
  </header>
  <nav data-dc-id="views" class="tabs" aria-label="Strength views">
    <button data-dc-id="view-estimate" data-view="estimate" aria-pressed="true">Estimated 1RM</button>
    <button data-dc-id="view-reps" data-view="reps" aria-pressed="false">Load by rep count</button>
    <button data-dc-id="view-blocks" data-view="blocks" aria-pressed="false">Training blocks</button>
  </nav>
  <section data-dc-id="strength" class="panel" id="panel" aria-label="Strength chart"></section>
</main>`);
document.querySelectorAll('button[data-view]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.view === initialView)));
const weeks = [
    [[5,185],[8,165]], [[3,200],[5,190]], [[5,190],[8,170]], [[3,205],[8,170]],
    [[5,195],[8,175]], [[3,205],[5,190]], [[5,190],[8,170]], [[3,210],[8,175]],
    [[5,200],[8,180]], [[3,215],[5,205]], [[5,205],[8,185]], [[3,225],[8,190]]
  ];
  const estimate = ([reps, load]) => load * (1 + reps / 30);
  const best = weeks.map(sets => sets.reduce((a, b) => estimate(a) > estimate(b) ? a : b));
  const rawEstimates = best.map(estimate);
  const estimated = rawEstimates.map(Math.round);
  const trailingAverage = rawEstimates.map((_, i) =>
    i < 2 ? null : Math.round((rawEstimates[i - 2] + rawEstimates[i - 1] + rawEstimates[i]) / 3));
  const recentAverage = trailingAverage.at(-1);
  const highestEstimate = Math.round(Math.max(...rawEstimates));
  const latestEstimate = estimated.at(-1);
  const colors = ['#60a5fa', '#2dd4bf', '#c084fc'];
  const repCounts = [3, 5, 8];
  const panel = document.getElementById('panel');
  let view = initialView;
  let block = initialBlock;
  let selected = Math.min(weeks.length - 1, Math.max(0, initialWeek - 1));
  let observer;

  function legend(items) {
    return `<div class="legend" data-dc-id="${view}-legend">${items.map(([label, color]) =>
      `<span><i class="dot" style="--color:${color}"></i>${label}</span>`).join('')}</div>`;
  }

  function render() {
    observer?.disconnect();

    if (view === 'blocks') {
      const bestInBlock = (start, reps) => Math.max(...weeks.slice(start, start + 4)
        .flatMap(sets => sets.filter(set => set[0] === reps).map(set => set[1])));
      const earlierColor = '#94a3b8';
      const laterColor = colors[0];
      const row = reps => {
        const earlier = bestInBlock(0, reps);
        const later = bestInBlock(block, reps);
        const bar = (load, top, color) =>
          `<div class="bar" style="top:${top}px;width:${100 * load / 250}%;background:${color}">${load} lb</div>`;
        return `<div class="block-row" data-dc-id="block-${reps}"><strong>${reps} reps</strong>
          <div class="track" aria-label="${earlier} lb earlier, ${later} lb later">
            ${bar(earlier, 1, earlierColor)}${bar(later, 20, laterColor)}
          </div><span class="delta">${later >= earlier ? '+' : '−'}${Math.abs(later - earlier)} lb</span></div>`;
      };
      panel.innerHTML = `<h2 data-dc-id="${view}-heading">Best logged sets by training block</h2>
        <p class="sub" data-dc-id="${view}-sub">Compare your best recorded load at each rep count over two four-week blocks.</p>
        <div class="tabs" aria-label="Compare weeks">
          <button data-dc-id="block-4" data-block="4" aria-pressed="${block === 4}">Compare weeks 5–8</button>
          <button data-dc-id="block-8" data-block="8" aria-pressed="${block === 8}">Compare weeks 9–12</button>
        </div>
        ${legend([['Weeks 1–4', earlierColor], [block === 4 ? 'Weeks 5–8' : 'Weeks 9–12', laterColor]])}
        ${repCounts.map(row).join('')}
        <p class="note" data-dc-id="${view}-note">Best for seeing which rep counts improved between blocks.</p>`;
      panel.querySelectorAll('[data-block]').forEach(button => button.onclick = () => {
        block = Number(button.dataset.block);
        render();
        panel.querySelector(`[data-block="${block}"]`).focus();
      });
      return;
    }

    const isEstimate = view === 'estimate';
    panel.innerHTML = isEstimate
      ? `<h2 data-dc-id="${view}-heading">Estimated one-rep maximum (1RM)</h2>
        <p class="sub" data-dc-id="${view}-sub">Predicted weight for one repetition from logged weight and reps.</p>
        <div class="stats" data-dc-id="${view}-stats">
          <div class="stat" data-dc-id="${view}-stat-recent"><span>Recent average (last 3 sessions)</span><strong>${recentAverage} lb</strong></div>
          <div class="stat" data-dc-id="${view}-stat-highest"><span>Highest estimate (last 12 weeks)</span><strong>${highestEstimate} lb</strong></div>
          <div class="stat" data-dc-id="${view}-stat-latest"><span>Latest estimate (Week 12)</span><strong>${latestEstimate} lb</strong></div>
        </div>
        ${legend([['Session estimate', colors[0]], ['3-session average', colors[1]]])}`
      : `<h2 data-dc-id="${view}-heading">Heaviest logged set by rep count</h2>
        <p class="sub" data-dc-id="${view}-sub">See how much weight you actually lifted at 3, 5, and 8 reps.</p>
        ${legend(repCounts.map((reps, i) => [`${reps} reps`, colors[i]]))}`;
    panel.insertAdjacentHTML('beforeend', `<canvas data-dc-id="${view}-chart" tabindex="0" aria-label="${isEstimate ? 'Estimated 1RM chart in pounds. Use the left and right arrow keys to inspect weeks.' : 'Weekly strength chart. Use the left and right arrow keys to inspect weeks.'}"></canvas>
      <div class="detail" data-dc-id="${view}-detail" role="status"></div>
      <p class="note" data-dc-id="${view}-note">${isEstimate
        ? 'Estimates assume similar effort across sets. Select a week to see the logged set behind its estimate.'
        : 'Each dot is an observed set. Select a week to see what you logged.'}</p>`);

    const canvas = panel.querySelector('canvas');
    const detail = panel.querySelector('.detail');
    const series = isEstimate ? [estimated, trailingAverage] : repCounts.map(reps =>
      weeks.map(sets => sets.find(set => set[0] === reps)?.[1] ?? null));
    const ink = getComputedStyle(panel).color;
    const axis = getComputedStyle(panel.querySelector('.sub')).color;
    const min = isEstimate ? 210 : 160;
    const max = isEstimate ? 250 : 240;
    const step = isEstimate ? 10 : 20;
    const left = 44, right = 18, top = 14, bottom = 30;

    function draw() {
      const {width, height} = canvas.getBoundingClientRect();
      if (width <= left + right) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      const ctx = canvas.getContext('2d');
      ctx.scale(dpr, dpr);
      const x = i => left + i * (width - left - right) / (weeks.length - 1);
      const y = value => top + (max - value) * (height - top - bottom) / (max - min);
      ctx.font = '11px system-ui, sans-serif';
      for (let value = min; value <= max; value += step) {
        ctx.globalAlpha = .23;
        ctx.strokeStyle = axis;
        ctx.beginPath(); ctx.moveTo(left, y(value)); ctx.lineTo(width - right, y(value)); ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.fillStyle = axis;
        ctx.fillText(String(value), 7, y(value) + 4);
      }
      ctx.textAlign = 'center';
      [0, 3, 7, 11].forEach(i => ctx.fillText(`Wk ${i + 1}`, x(i), height - 8));
      ctx.globalAlpha = .35;
      ctx.strokeStyle = ink;
      ctx.setLineDash([3, 4]);
      ctx.beginPath(); ctx.moveTo(x(selected), top); ctx.lineTo(x(selected), height - bottom); ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      series.forEach((values, index) => {
        const points = values.flatMap((value, i) => value === null ? [] : [[i, value]]);
        ctx.strokeStyle = ctx.fillStyle = colors[index];
        ctx.lineWidth = 2;
        ctx.beginPath();
        points.forEach(([i, value], point) =>
          point === 0 ? ctx.moveTo(x(i), y(value)) : ctx.lineTo(x(i), y(value)));
        ctx.stroke();
        points.forEach(([i, value]) => {
          ctx.beginPath(); ctx.arc(x(i), y(value), i === selected ? 5 : 3, 0, Math.PI * 2); ctx.fill();
        });
      });
      const setText = ([reps, load]) => `${load} lb × ${reps}`;
      detail.textContent = isEstimate
        ? `Week ${selected + 1} · ${estimated[selected]} lb estimated 1RM · Logged ${setText(best[selected])}`
        : `Week ${selected + 1} · ${weeks[selected].map(setText).join(' and ')}`;
    }

    canvas.onclick = event => {
      const bounds = canvas.getBoundingClientRect();
      const fraction = (event.clientX - bounds.left - left) / (bounds.width - left - right);
      selected = Math.min(weeks.length - 1, Math.max(0, Math.round(fraction * (weeks.length - 1))));
      draw();
    };
    canvas.onkeydown = event => {
      if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      event.preventDefault();
      selected = Math.min(weeks.length - 1, Math.max(0, selected + (event.key === 'ArrowRight' ? 1 : -1)));
      draw();
    };
    observer = new ResizeObserver(draw);
    observer.observe(canvas);
    draw();
  }

  document.querySelectorAll('button[data-view]').forEach(button => button.onclick = () => {
    view = button.dataset.view;
    document.querySelectorAll('button[data-view]').forEach(item =>
      item.setAttribute('aria-pressed', String(item === button)));
    render();
  });
  render();
