(() => {
  const params = new URLSearchParams(location.search);
  const label = params.get("label") || params.get("key") || "Ticket";
  const key = params.get("key") || "";
  document.title = label;
  const el = document.getElementById("key");
  if (el) {
    el.textContent = label;
  }
  const hint = document.querySelector(".hint");
  if (hint && key) {
    hint.textContent = `Jira family ${key}`;
  }
})();
