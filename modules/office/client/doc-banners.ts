/** Horizontal ornaments embedded as ordinary pictures. Text and dates stay in editable paragraphs. */
export function ornament(name: "ridge" | "tide" | "prism" | "dunes" | "linen", width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width * 2;
  canvas.height = height * 2;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(2, 2);
  if (name === "linen") {
    ctx.fillStyle = "#f5f0e8";
    ctx.fillRect(0, 0, width, height);
    for (let x = 0; x < width; x += 5) {
      ctx.fillStyle = x % 40 === 0 ? "#974b3c" : "#bea691";
      ctx.fillRect(x, 0, x % 40 === 0 ? 2 : 0.7, height);
    }
  } else if (name === "prism") {
    ctx.fillStyle = "#dff4fa";
    ctx.fillRect(0, 0, width, height);
    ctx.globalAlpha = 0.78;
    for (const [i, color] of ["#40319c", "#8e90e9", "#00a3b5", "#283c96"].entries()) {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(i * width / 4 - 125, height);
      ctx.lineTo(i * width / 4 + 40, 0);
      ctx.lineTo(i * width / 4 + 190, 0);
      ctx.lineTo(i * width / 4 + 312, height);
      ctx.fill();
    }
  } else if (name === "tide") {
    const gradient = ctx.createLinearGradient(0, 0, width, 0);
    gradient.addColorStop(0, "#593483");
    gradient.addColorStop(0.47, "#a589d4");
    gradient.addColorStop(0.72, "#48b6b0");
    gradient.addColorStop(1, "#064d51");
    ctx.fillStyle = gradient;
    for (let x = 0; x < width; x += 14) {
      const h = height * (0.58 + 0.24 * Math.cos(x / 30) + 0.14 * Math.cos(x / 58));
      ctx.beginPath();
      ctx.roundRect(x, (height - h) / 2, 10, h, 5);
      ctx.fill();
    }
  } else {
    const warm = name === "dunes";
    ctx.fillStyle = warm ? "#f9efe1" : "#f4f3ef";
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = warm ? "#ec893a" : "#dc4336";
    ctx.beginPath();
    ctx.arc(width * (warm ? 0.22 : 0.72), height * 0.4, height * 0.26, 0, 2 * Math.PI);
    ctx.fill();
    const layers = warm ? ["#ebcca8", "#d39868", "#ad5935"] : ["#a09f9b", "#555554", "#181817"];
    layers.forEach((color, i) => {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(0, height);
      for (let x = 0; x <= width; x++) {
        const offset = x + i * 137;
        const slope = warm ? Math.cos(offset / 83) : Math.sin(offset / 58) + 0.2 * Math.cos(x / 16) + 0.09 * Math.cos(offset / 5);
        ctx.lineTo(x, height * (0.52 + 0.15 * i + slope * 0.18));
      }
      ctx.lineTo(width, height);
      ctx.fill();
    });
  }
  return canvas.toDataURL();
}
