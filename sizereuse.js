// 新增尺寸版型：新尺寸跟已經有的尺寸比例相近時，照它的排版換算，不叫 AI（不花 token）。
// 按「送出」時 claude.js 先呼叫 window.sizeReuse.find()；有找到就跳窗問要套用還是透過 AI。
// 換算：所有圖層用同一個倍率縮放（不變形、彼此的大小關係不變），多出來的空間照圖層原本的位置分配：
//   靠上的留在上面、靠下的留在下面、中間的留在中間；原本疊在一起、或上下靠很近的（例如標題和副標）當成一組一起移。
//   算出來不會超出畫布；萬一多出新的重疊，就改成分開移。
(() => {
  const MAX_DIFF = 0.2; // 比例差 20% 以內才算相近
  const NEAR = 0.03; // 上下間隔不到畫布高的 3% 算靠很近
  const SMALL = 12; // 縮小後不到這麼高的圖層提醒可能看不清楚（px）

  const isBackground = (name) => sameLayerName(name, "$BG");

  // 1:2.33、1.91:1
  function ratioText(w, h) {
    const n = (value) => String(Math.round(value * 100) / 100);
    return w >= h ? `${n(w / h)}:1` : `1:${n(h / w)}`;
  }

  function ratioDiff(a, b) {
    const x = a.w / a.h;
    const y = b.w / b.h;
    return Math.max(x / y, y / x) - 1;
  }

  // 這個 layout 裡看得到的圖層設定；沒有或隱藏回傳 null
  function visibleSpec(variant, name) {
    const elements = variant.elements || {};
    const key = matchLayerName(Object.keys(elements), name);
    const spec = key && elements[key];
    return spec && !spec.hidden ? spec : null;
  }

  // 找最相近的尺寸。layers＝新版面要有的圖層；count＝要幾組 layout
  // 回傳 { template, variants（要沿用的 count 組）, canvas, diff }；
  // 有相近的但不能用時回傳 { reason }；完全沒有相近的回傳 null
  function find(templates, size, layers, count) {
    const near = templates
      .filter((template) => template && !template.builtin && template.values && template.values.variants)
      .map((template) => {
        const close = template.values.variants.filter((variant) => {
          const canvas = variantCanvasSize(template.values, variant);
          return ratioDiff(size, { w: canvas.width, h: canvas.height }) <= MAX_DIFF;
        });
        if (!close.length) {
          return null;
        }
        const canvas = variantCanvasSize(template.values, close[0]);
        // 新版面要的圖層，參考的 layout 都要有，不然不知道放哪裡
        const variants = close.filter((variant) =>
          layers.every((name) => isBackground(name) || visibleSpec(variant, name)));
        return {
          template,
          variants,
          total: close.length,
          canvas: { w: canvas.width, h: canvas.height },
          diff: ratioDiff(size, { w: canvas.width, h: canvas.height }),
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.diff - b.diff);
    if (!near.length) {
      return null;
    }
    const usable = near.find((item) => item.variants.length >= count);
    if (usable) {
      return { ...usable, variants: usable.variants.slice(0, count) };
    }
    const best = near.slice().sort((a, b) => b.variants.length - a.variants.length || a.diff - b.diff)[0];
    const { name } = best.template;
    if (!best.variants.length) {
      const lacking = layers.filter((layer) => !isBackground(layer) && !visibleSpec(best.template.values.variants[0], layer));
      return { reason: `「${name}」比例相近，但它的版面少了 ${lacking.join("、") || "部分圖層"}` };
    }
    return { reason: `「${name}」比例相近，但可以沿用的 layout 只有 ${best.variants.length} 組，這次要 ${count} 組` };
  }

  const overlapX = (a, b) => Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const overlapY = (a, b) => Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  const overlaps = (a, b) => overlapX(a, b) > 1 && overlapY(a, b) > 1;

  // 疊在一起、或上下間隔不到 near 的圖層分成一組；near 是 null＝每個圖層自己一組
  function clusters(boxes, near) {
    if (near === null) {
      return boxes.map((box) => [box]);
    }
    const groups = [];
    boxes.forEach((box) => {
      const hit = groups.filter((group) =>
        group.some((other) => overlapX(box, other) > 1 && overlapY(box, other) > 1 - near));
      hit.forEach((group) => groups.splice(groups.indexOf(group), 1));
      groups.push([box, ...hit.flat()]);
    });
    return groups;
  }

  // 一個 layout 換算到新尺寸 → { elements, small（可能太小的圖層）}
  // aspectOf(name)＝圖層的高÷寬，模板沒設框高時用
  function convert(variant, canvas, size, layers, aspectOf) {
    const scale = Math.min(size.w / canvas.w, size.h / canvas.h);
    const spare = { x: size.w - canvas.w * scale, y: size.h - canvas.h * scale };
    const elements = {};
    const boxes = [];
    // 這次沒有的圖層（例如參考的版面多了 $Badge）：先隱藏
    Object.keys(variant.elements || {}).forEach((name) => {
      if (!matchLayerName(layers, name)) {
        elements[name] = { ...variant.elements[name], hidden: true };
      }
    });
    layers.forEach((name) => {
      if (isBackground(name)) {
        elements[name] = { leftPercent: 0, topPercent: 0, widthPercent: 100 };
        return;
      }
      const spec = visibleSpec(variant, name);
      const w = (spec.widthPercent / 100) * canvas.w;
      const framed = Number(spec.heightPercent) > 0;
      boxes.push({
        name,
        spec,
        framed,
        x: (spec.leftPercent / 100) * canvas.w,
        y: (spec.topPercent / 100) * canvas.h,
        w,
        h: framed ? (spec.heightPercent / 100) * canvas.h : w * (aspectOf(name) || 1),
      });
    });
    const percent = (value, total) => Math.round((value / total) * 10000) / 100;
    // 一組在畫布裡偏前還是偏後：0＝貼上緣（左緣）、1＝貼下緣（右緣）
    const place = (start, length, total) =>
      total - length > total * 0.02 ? Math.min(1, Math.max(0, start / (total - length))) : 0.5;
    const move = (group) => {
      const left = Math.min(...group.map((box) => box.x));
      const top = Math.min(...group.map((box) => box.y));
      const width = Math.max(...group.map((box) => box.x + box.w)) - left;
      const height = Math.max(...group.map((box) => box.y + box.h)) - top;
      const dx = spare.x * place(left, width, canvas.w);
      const dy = spare.y * place(top, height, canvas.h);
      return group.map((box) => ({
        box,
        x: box.x * scale + dx,
        y: box.y * scale + dy,
        w: box.w * scale,
        h: box.h * scale,
      }));
    };
    // 先把靠近的一起移；多出原本沒有的重疊就改試下一種
    const plans = [canvas.h * NEAR, 0, null].map((near) => clusters(boxes, near).flatMap(move));
    const clean = (plan) =>
      plan.every((a, i) => plan.slice(i + 1).every((b) => !overlaps(a, b) || overlaps(a.box, b.box)));
    (plans.find(clean) || plans[0]).forEach(({ box, ...now }) => {
      const out = {
        ...box.spec,
        leftPercent: percent(now.x, size.w),
        topPercent: percent(now.y, size.h),
        widthPercent: percent(now.w, size.w),
      };
      if (box.framed) {
        out.heightPercent = percent(now.h, size.h);
      }
      elements[box.name] = out;
    });
    return { elements, small: boxes.filter((box) => box.h * scale < SMALL).map((box) => box.name) };
  }

  // 找到的結果 → Resize 模板 { module, small }
  function build(match, size, name, layers, aspectOf) {
    const small = new Set();
    const variants = match.variants.map((variant, index) => {
      const own = variantCanvasSize(match.template.values, variant);
      const result = convert(variant, { w: own.width, h: own.height }, size, layers, aspectOf);
      result.small.forEach((layer) => small.add(layer));
      const out = { outputDocument: `${size.w}x${size.h}_${index + 1}`, elements: result.elements };
      if (Array.isArray(variant.order)) {
        out.order = variant.order.slice();
      }
      return out;
    });
    return { module: { name, values: { width: size.w, height: size.h, variants } }, small: [...small] };
  }

  // 跳窗。list：[{ size, match }]；回傳 "reuse"｜"ai"｜""（關掉視窗＝不送出）
  async function ask(list) {
    const dialog = document.getElementById("size-reuse-dialog");
    const lines = list.map(({ size, match }) => {
      const { canvas, diff, template, variants } = match;
      const percent = Math.round(diff * 100);
      return (
        `新尺寸 ${size.w}x${size.h}（${ratioText(size.w, size.h)}）和「${template.name}」（${ratioText(canvas.w, canvas.h)}）` +
        `${percent ? `比例相似，差約 ${percent}%` : "比例相同"}。\n會沿用：${variants.map((variant) => variant.outputDocument).join("、")}`
      );
    });
    document.getElementById("size-reuse-text").textContent = `${lines.join("\n\n")}\n\n請問要直接套用相關排版邏輯嗎？`;
    let choice = "";
    const pick = (value) => () => {
      choice = value;
      dialog.close(value);
    };
    document.getElementById("btn-size-reuse-ok").onclick = pick("reuse");
    document.getElementById("btn-size-reuse-ai").onclick = pick("ai");
    await showDialog(dialog, "有相似的尺寸").catch(() => false);
    return choice;
  }

  window.sizeReuse = { find, build, ask, ratioText };
})();
