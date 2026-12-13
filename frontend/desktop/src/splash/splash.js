;(() => {
  const params = new URLSearchParams(location.search)
  const hex = (value) => (/^#[0-9a-f]{6}$/i.test(value ?? "") ? value : undefined)
  const root = document.documentElement
  root.dataset.colorScheme = params.get("scheme") === "light" ? "light" : "dark"
  const background = hex(params.get("background"))
  const foreground = hex(params.get("foreground"))
  if (background) root.style.setProperty("--background-base", background)
  if (foreground) root.style.setProperty("--text-strong", foreground)

  const launch = document.querySelector(".launch")
  const state = params.get("state")
  if (state !== "failure") {
    if (state === "install") launch.querySelector("p").textContent = "Installing in Applications"
    return
  }

  launch.remove()
  const recovery = document.querySelector(".recovery")
  recovery.hidden = false
  const notice = document.getElementById("notice")
  const restart = document.getElementById("restart")
  const quit = document.getElementById("quit")
  const copy = document.getElementById("copy")
  const details = recovery.querySelector("pre")
  const actions = window.startupRecovery
  restart.focus()
  copy.disabled = true
  actions.details().then(
    (message) => {
      details.textContent = message
      copy.disabled = false
    },
    () => {
      details.textContent = "The app couldn’t read the startup error."
    },
  )
  copy.onclick = async () => {
    notice.textContent = ""
    await actions.copy().then(
      () => (notice.textContent = "Details copied."),
      () => (notice.textContent = "Select the details above and copy them manually."),
    )
  }
  for (const button of [restart, quit]) {
    button.onclick = async () => {
      restart.disabled = quit.disabled = true
      notice.textContent = button === restart ? "Restarting OpenScience…" : "Quitting OpenScience…"
      await actions[button.id]().catch(() => undefined)
      // A successful shutdown ends this renderer before the call returns.
      restart.disabled = quit.disabled = false
      notice.textContent = "OpenScience couldn’t close. Try again."
    }
  }
})()
