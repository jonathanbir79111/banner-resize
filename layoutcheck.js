// ---------- 圖層重製：匯入版面後的自動檢查（純計算，不用 AI） ----------
// 用原圖的版面當標準：原本切齊、置中、一樣大的圖層，重排後也應該一樣。
// 只抓小誤差；差很多代表是刻意改的排法，不當成問題。
// tools.js 用 window.layoutCheck.find(base, now, skip) 找問題、fix(now, issues) 算出修好的位置。

(function setupLayoutCheck() {
  const ALIGN_LIMIT = 0.08; // 差在畫布的 8% 以內才當成「沒對齊」，更大就是刻意的
  const ALIGN_TOLERANCE = 1.5; // 這麼小的誤差看不出來，不提醒（px）
  const BLOCK_LIMIT = 0.15; // 整組偏離正中間 15% 以內才當成沒置中
  const COVER = 0.8; // 寬、高都佔畫布 8 成以上＝背景、外框，不檢查

  // 版面 JSON → Map(名稱 → { left, top, w, h })，隱藏的不算
  function boxesOf(layout) {
    const map = new Map();
    Object.keys(layout.elements).forEach((name) => {
      const e = layout.elements[name];
      if (!e.hidden) {
        map.set(name, { left: e.x, top: e.y, w: e.w, h: e.h });
      }
    });
    return map;
  }

  const right = (b) => b.left + b.w;
  const bottom = (b) => b.top + b.h;
  const centerX = (b) => b.left + b.w / 2;
  const centerY = (b) => b.top + b.h / 2;
  const overlapX = (a, b) => Math.min(right(a), right(b)) - Math.max(a.left, b.left);
  const overlapY = (a, b) => Math.min(bottom(a), bottom(b)) - Math.max(a.top, b.top);
  const sameRow = (a, b) => overlapY(a, b) >= Math.min(a.h, b.h) * 0.5;
  const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance;
  const isCover = (b, layout) => b.w >= layout.width * COVER && b.h >= layout.height * COVER;

  // 把符合 same(a, b) 的名稱分組，只留 2 個以上的
  function groupBy(names, same) {
    const groups = [];
    names.forEach((name) => {
      const group = groups.find((list) => same(list[0], name));
      if (group) {
        group.push(name);
      } else {
        groups.push([name]);
      }
    });
    return groups.filter((list) => list.length > 1);
  }

  // 一組裡以誰為準：跟最多圖層一致的那個；一樣多就用排在最上面（再來最左邊）的
  function pickReference(names, boxes, agrees) {
    const score = (name) => names.filter((other) => agrees(boxes.get(name), boxes.get(other))).length;
    return names
      .slice()
      .sort((a, b) => {
        const A = boxes.get(a);
        const B = boxes.get(b);
        return score(b) - score(a) || A.top - B.top || A.left - B.left;
      })[0];
  }

  const average = (list) => list.reduce((sum, n) => sum + n, 0) / list.length;

  // 一排裡相鄰兩個的間距（負的＝疊到），list 已經由左到右排好
  const gapsOf = (list) => list.slice(1).map((b, i) => b.left - right(list[i]));
  const spreadOf = (gaps) => Math.max(...gaps) - Math.min(...gaps);

  // 「一排字」：原圖裡大小差不多、跟同伴排在同一行的，現在 3 個以上排在同一行（原圖分成幾行都可以）。
  // 回傳 [{ names（由左到右）, spread（原圖間距本來差多少，佔寬度的比例）, overlap（原圖本來疊多少）, level（原圖有沒有上下對齊） }]
  function findRuns(names, before, after) {
    const alike = (a, b) => near(a.w, b.w, Math.max(a.w, b.w) * 0.2) && near(a.h, b.h, Math.max(a.h, b.h) * 0.2);
    const runs = [];
    groupBy(names, (a, b) => alike(before.get(a), before.get(b))).forEach((family) => {
      const rows = groupBy(family, (a, b) => sameRow(before.get(a), before.get(b)));
      const lined = rows.flat();
      const rowBoxes = rows.map((row) => row.map((name) => before.get(name)).sort((a, b) => a.left - b.left));
      groupBy(lined, (a, b) => sameRow(after.get(a), after.get(b)))
        .filter((run) => run.length >= 3)
        .forEach((run) => {
          run.sort((a, b) => after.get(a).left - after.get(b).left);
          const boxes = run.map((name) => after.get(name));
          const from = boxes[0].left;
          const to = right(boxes[boxes.length - 1]);
          // 中間夾著別的圖層：不是單純一排
          const mixed = names.some((name) => {
            const b = after.get(name);
            return !run.includes(name) && sameRow(b, boxes[0]) && centerX(b) > from && centerX(b) < to;
          });
          if (mixed) {
            return;
          }
          const width = average(run.map((name) => before.get(name).w));
          const gaps = rowBoxes.map(gapsOf);
          runs.push({
            names: run,
            spread: Math.max(...gaps.map(spreadOf)) / width,
            overlap: Math.max(0, -Math.min(...gaps.flat())) / width,
            level: rowBoxes.every((row) =>
              row.every((b) => near(centerY(b), average(row.map(centerY)), Math.max(2, b.h * 0.08)))),
          });
        });
    });
    return runs;
  }

  // 全部內容合起來的範圍（背景、外框不算）；沒有內容回傳 null
  function blockOf(boxes, layout) {
    const list = [...boxes.values()].filter((b) => !isCover(b, layout));
    if (!list.length) {
      return null;
    }
    const left = Math.min(...list.map((b) => b.left));
    const top = Math.min(...list.map((b) => b.top));
    return { left, top, w: Math.max(...list.map(right)) - left, h: Math.max(...list.map(bottom)) - top };
  }

  // base：原圖的版面；now：目前的版面；skip(name)：不檢查的圖層（例如勾成可變形的）
  // 回傳 [{ id, name, text, apply(box, boxes) }]；沒有 apply 的只提醒，不自動修
  function find(base, now, skip = () => false) {
    const before = boxesOf(base);
    const after = boxesOf(now);
    const names = [...after.keys()].filter(
      (name) =>
        before.has(name) && !skip(name) && !isCover(before.get(name), base) && !isCover(after.get(name), now),
    );
    const issues = [];
    const add = (type, name, text, apply) => issues.push({ id: `${type}|${name}`, name, text, apply });
    const px = (n) => `${Math.max(1, Math.round(Math.abs(n)))}px`;
    const limitX = Math.max(8, now.width * ALIGN_LIMIT);
    const runs = findRuns(names, before, after);
    const inRun = new Set(runs.flatMap((run) => run.names));

    // 1. 變形
    names.forEach((name) => {
      const a = before.get(name);
      const b = after.get(name);
      const ratio = a.w / a.h;
      // 整數像素的進位誤差：小圖層差 1px 比例就會跑掉一點
      if (Math.abs(b.w - b.h * ratio) > Math.max(2, b.w * 0.03) && Math.abs(b.h - b.w / ratio) > Math.max(2, b.h * 0.03)) {
        add("ratio", name, `${name} 被壓扁或拉長了`, (box) => {
          const w = Math.min(box.w, box.h * ratio);
          resize(box, w, w / ratio);
        });
      }
    });

    // 2. 原本一樣大的，現在大小不同（差太多＝刻意分大小）
    groupBy(names, (a, b) => {
      const A = before.get(a);
      const B = before.get(b);
      return near(A.w, B.w, Math.max(1.5, A.w * 0.03)) && near(A.h, B.h, Math.max(1.5, A.h * 0.03));
    }).forEach((group) => {
      const sameSize = (a, b) => near(a.h, b.h, Math.max(1.5, a.h * 0.04));
      const ref = pickReference(group, after, sameSize);
      group.forEach((name) => {
        const a = after.get(ref);
        const b = after.get(name);
        if (name !== ref && !sameSize(a, b) && near(a.h, b.h, a.h * 0.4)) {
          add("size", name, `${name} 跟 ${ref} 大小不一樣（${Math.round(b.w)}×${Math.round(b.h)}，${ref} 是 ${Math.round(a.w)}×${Math.round(a.h)}）`, (box, boxes) => {
            const h = boxes.get(ref).h;
            resize(box, (box.w * h) / box.h, h);
          });
        }
      });
    });

    // 3. 原本左緣切齊的
    const inColumn = new Set();
    groupBy(names, (a, b) => {
      const A = before.get(a);
      const B = before.get(b);
      return near(A.left, B.left, Math.max(1.5, base.width * 0.005)) && !sameRow(A, B);
    }).forEach((group) => {
      const ref = pickReference(group, after, (a, b) => near(a.left, b.left, ALIGN_TOLERANCE));
      group.forEach((name) => {
        const diff = after.get(name).left - after.get(ref).left;
        if (inRun.has(name) || Math.abs(diff) > limitX || (name !== ref && sameRow(after.get(name), after.get(ref)))) {
          return; // 已經改成別的排法
        }
        inColumn.add(name);
        if (Math.abs(diff) > ALIGN_TOLERANCE) {
          add("left", name, `${name} 左緣沒對齊 ${ref}，差 ${px(diff)}`, (box, boxes) => {
            box.left = boxes.get(ref).left;
          });
        }
      });
    });

    // 4. 原本同一行、上下置中對齊的
    const rowTolerance = (a, b) => Math.max(2, Math.min(a.h, b.h) * 0.15);
    const rowAligned = (a, b) => sameRow(a, b) && near(centerY(a), centerY(b), rowTolerance(a, b));
    groupBy(names, (a, b) => rowAligned(before.get(a), before.get(b))).forEach((group) => {
      // 以最高的為準（通常是圖示），文字跟著對
      const ref = group.slice().sort((a, b) => after.get(b).h - after.get(a).h)[0];
      group.forEach((name) => {
        const a = after.get(ref);
        const b = after.get(name);
        const diff = centerY(b) - centerY(a);
        if (name !== ref && !inRun.has(name) && sameRow(a, b) && Math.abs(diff) > rowTolerance(a, b)) {
          add("row", name, `${name} 跟 ${ref} 沒有上下置中對齊，差 ${px(diff)}`, (box, boxes) => {
            box.top = centerY(boxes.get(ref)) - box.h / 2;
          });
        }
      });
    });

    // 5. 一排字：上下對齊、間距平均（頭尾不動，中間平均分配）
    runs.forEach((run) => {
      const boxes = run.names.map((name) => after.get(name));
      const label = `${run.names[0]}～${run.names[run.names.length - 1]}`;
      const middle = (list) => average(list.map(centerY));
      const uneven = Math.max(...boxes.map((b) => Math.abs(centerY(b) - middle(boxes))));
      if (run.level && uneven > Math.max(2, boxes[0].h * 0.08)) {
        add("level", label, `${label} 這一排沒有上下對齊，差 ${px(uneven)}`, (_box, all) => {
          const list = run.names.map((name) => all.get(name));
          const y = middle(list);
          list.forEach((b) => {
            b.top = y - b.h / 2;
          });
        });
      }
      const width = average(boxes.map((b) => b.w));
      const gaps = gapsOf(boxes).sort((a, b) => a - b);
      const spread = spreadOf(gaps);
      const usual = gaps[Math.floor((gaps.length - 1) / 2)];
      const tolerance = Math.max(2.5, width * Math.max(0.08, run.spread * 1.2));
      // 只有某幾格特別寬、其他都一樣＝刻意分段（例如「買1送1　快樂消薯」），不動
      const phrased = gaps[gaps.length - 1] - usual > width * 0.25 && usual - gaps[0] <= tolerance;
      if (spread > tolerance && spread <= width && !phrased) {
        add("gap", label, `${label} 這一排間距不平均，差 ${px(spread)}`, (_box, all) => {
          const list = run.names.map((name) => all.get(name));
          const from = list[0].left;
          const to = right(list[list.length - 1]);
          const gap = (to - from - list.reduce((sum, b) => sum + b.w, 0)) / (list.length - 1);
          let x = from;
          list.forEach((b) => {
            b.left = x;
            x += b.w + gap;
          });
        });
      }
    });

    // 6. 原本在畫布水平正中間的
    let hasCenter = false; // 有單獨置中的圖層：整組就不再左右移，免得把它移歪
    names.forEach((name) => {
      const diff = centerX(after.get(name)) - now.width / 2;
      if (
        !inRun.has(name) &&
        near(centerX(before.get(name)), base.width / 2, Math.max(1.5, base.width * 0.01)) &&
        Math.abs(diff) <= limitX
      ) {
        hasCenter = true;
      }
      if (
        !inRun.has(name) &&
        !inColumn.has(name) &&
        near(centerX(before.get(name)), base.width / 2, Math.max(1.5, base.width * 0.01)) &&
        Math.abs(diff) > ALIGN_TOLERANCE &&
        Math.abs(diff) <= limitX
      ) {
        add("center", name, `${name} 沒有水平置中，差 ${px(diff)}`, (box) => {
          box.left = (now.width - box.w) / 2;
        });
      }
    });

    // 7. 超出畫布（原圖就超出的不算）
    const outside = (b, layout) =>
      Math.max(-b.left, -b.top, right(b) - layout.width, bottom(b) - layout.height);
    names.forEach((name) => {
      const b = after.get(name);
      const over = outside(b, now);
      if (over > 1 && outside(before.get(name), base) <= 1) {
        const fits = b.w <= now.width && b.h <= now.height;
        add("outside", name, `${name} 超出畫布 ${px(over)}`, fits
          ? (box) => {
              box.left = Math.min(Math.max(box.left, 0), now.width - box.w);
              box.top = Math.min(Math.max(box.top, 0), now.height - box.h);
            }
          : undefined);
      }
    });

    // 8. 原本沒疊到、現在疊到：解法不只一種，只提醒。
    // 一排字原本就互相疊一點的（例如圓形底的字），換行後新的鄰居疊一樣多不算
    const usualOverlap = (name, other) => {
      const run = runs.find((item) => item.names.includes(name) && item.names.includes(other));
      const a = after.get(name);
      const b = after.get(other);
      return Boolean(run) && overlapX(a, b) <= Math.min(a.w, b.w) * (run.overlap * 1.3 + 0.03);
    };
    const overlaps = (a, b) => overlapX(a, b) > 2 && overlapY(a, b) > 2;
    names.forEach((name, i) => {
      names.slice(i + 1).forEach((other) => {
        const a = after.get(name);
        const b = after.get(other);
        const area = overlapX(a, b) * overlapY(a, b);
        if (
          overlaps(a, b) &&
          !overlaps(before.get(name), before.get(other)) &&
          !usualOverlap(name, other) &&
          area > Math.min(a.w * a.h, b.w * b.h) * 0.03
        ) {
          add("overlap", `${name}＋${other}`, `${name} 和 ${other} 疊在一起了`);
        }
      });
    });

    // 9. 全部內容合起來：原圖在正中間，現在偏一邊 → 整組一起移（排在最後，前面的都調完再置中）
    const oldBlock = blockOf(before, base);
    const block = blockOf(after, now);
    const shift = (type, text, start, size, total, others) => {
      if (!oldBlock || !block || block[size] > now[total]) {
        return;
      }
      const middle = (b) => b[start] + b[size] / 2;
      const diff = middle(block) - now[total] / 2;
      if (
        near(middle(oldBlock), base[total] / 2, Math.max(2, base[total] * 0.02)) &&
        Math.abs(diff) > ALIGN_TOLERANCE &&
        Math.abs(diff) <= Math.max(8, now[total] * BLOCK_LIMIT)
      ) {
        add(type, "整組", `整組沒有${text}置中，偏${others[diff > 0 ? 1 : 0]} ${px(diff)}`, (_box, all) => {
          const current = blockOf(all, now);
          const move = now[total] / 2 - middle(current);
          all.forEach((b) => {
            if (!isCover(b, now)) {
              b[start] += move;
            }
          });
        });
      }
    };
    if (!hasCenter) {
      shift("block-x", "左右", "left", "w", "width", ["左", "右"]);
    }
    shift("block-y", "上下", "top", "h", "height", ["上", "下"]);
    return issues;
  }

  // 改大小，左緣和垂直中心不動
  function resize(box, w, h) {
    box.top += (box.h - h) / 2;
    box.w = w;
    box.h = h;
  }

  // 依序套用（先大小、再位置），回傳有變動的 Map(名稱 → { left, top, right, bottom })
  function fix(now, issues) {
    const start = boxesOf(now);
    const boxes = boxesOf(now);
    issues.forEach((issue) => {
      if (issue.apply) {
        issue.apply(boxes.get(issue.name), boxes);
      }
    });
    const changed = new Map();
    boxes.forEach((b, name) => {
      const a = start.get(name);
      if (["left", "top", "w", "h"].some((key) => Math.abs(a[key] - b[key]) >= 0.5)) {
        changed.set(name, { left: b.left, top: b.top, right: right(b), bottom: bottom(b) });
      }
    });
    return changed;
  }

  window.layoutCheck = { find, fix };
})();
