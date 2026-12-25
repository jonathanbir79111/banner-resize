// ---------- 圖層重製：匯入版面後的自動檢查（純計算，不用 AI） ----------
// 用原圖的版面當標準：原本切齊、置中、一樣大的圖層，重排後也應該一樣。
// 只抓小誤差；差很多代表是刻意改的排法，不當成問題。
// tools.js 用 window.layoutCheck.find(base, now, skip) 找問題、fix(now, issues) 算出修好的位置。

(function setupLayoutCheck() {
  const ALIGN_LIMIT = 0.08; // 差在畫布的 8% 以內才當成「沒對齊」，更大就是刻意的
  const ALIGN_TOLERANCE = 1.5; // 這麼小的誤差看不出來，不提醒（px）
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
        if (Math.abs(diff) > limitX || (name !== ref && sameRow(after.get(name), after.get(ref)))) {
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
        if (name !== ref && sameRow(a, b) && Math.abs(diff) > rowTolerance(a, b)) {
          add("row", name, `${name} 跟 ${ref} 沒有上下置中對齊，差 ${px(diff)}`, (box, boxes) => {
            box.top = centerY(boxes.get(ref)) - box.h / 2;
          });
        }
      });
    });

    // 5. 原本在畫布水平正中間的
    names.forEach((name) => {
      const diff = centerX(after.get(name)) - now.width / 2;
      if (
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

    // 6. 超出畫布（原圖就超出的不算）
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

    // 7. 原本沒疊到、現在疊到：解法不只一種，只提醒
    const overlaps = (a, b) => overlapX(a, b) > 2 && overlapY(a, b) > 2;
    names.forEach((name, i) => {
      names.slice(i + 1).forEach((other) => {
        const a = after.get(name);
        const b = after.get(other);
        const area = overlapX(a, b) * overlapY(a, b);
        if (
          overlaps(a, b) &&
          !overlaps(before.get(name), before.get(other)) &&
          area > Math.min(a.w * a.h, b.w * b.h) * 0.03
        ) {
          add("overlap", `${name}＋${other}`, `${name} 和 ${other} 疊在一起了`);
        }
      });
    });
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
