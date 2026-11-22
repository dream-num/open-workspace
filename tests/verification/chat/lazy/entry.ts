async function route() {
  if (location.hash === "#/chat") {
    const { getChatSdk } = await import("./chat.ts");
    document.querySelector("output").textContent = getChatSdk();
  }
}
addEventListener("hashchange", route);
route();
