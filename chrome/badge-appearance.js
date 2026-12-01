const BadgeAppearance = (() => {
  const sources = Object.freeze(["ccf", "icore", "jcr"]);
  const automaticColors = Object.freeze({ textColor: "", boxColor: "" });
  const defaults = Object.freeze({
    fontSize: 100,
    boxSize: 100,
    transparency: 0,
    shadeByRank: true,
    colors: Object.freeze(Object.fromEntries(sources.map((source) => [source, automaticColors])))
  });

  const ranges = Object.freeze({
    fontSize: Object.freeze([75, 175]),
    boxSize: Object.freeze([50, 200]),
    transparency: Object.freeze([0, 100])
  });

  function normalize(values) {
    const saved = values ?? {};
    const percent = (name) => {
      const value = saved[name];
      const [min, max] = ranges[name];
      return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : defaults[name];
    };
    const color = (value) => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value)
      ? value.toLowerCase()
      : "";

    const colors = Object.fromEntries(sources.map((source) => {
      const custom = saved.colors?.[source];
      return [source, {
        textColor: color(custom?.textColor ?? saved.textColor),
        boxColor: color(custom?.boxColor ?? saved.boxColor)
      }];
    }));
    return {
      fontSize: percent("fontSize"),
      boxSize: percent("boxSize"),
      transparency: percent("transparency"),
      shadeByRank: saved.shadeByRank !== false,
      colors
    };
  }

  function apply(wrapper, values) {
    const appearance = normalize(values);
    const style = wrapper.style;
    style.setProperty("--vl-font-scale", appearance.fontSize / 100);
    style.setProperty("--vl-box-scale", appearance.boxSize / 100);
    style.setProperty("--vl-rank-shading", appearance.shadeByRank ? 1 : 0);
    style.setProperty("--vl-box-opacity", (100 - appearance.transparency) + "%");
    for (const [source, { textColor, boxColor }] of Object.entries(appearance.colors)) {
      for (const [suffix, color] of [["label", textColor], ["fill", boxColor]]) {
        const property = `--vl-${source}-${suffix}`;
        if (color) style.setProperty(property, color);
        else style.removeProperty(property);
      }
    }
  }

  return Object.freeze({ sources, defaults, ranges, normalize, apply });
})();
