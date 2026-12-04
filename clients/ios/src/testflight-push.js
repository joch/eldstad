export function showPushTest(push) {
  const section = document.createElement("section");
  section.className = "add-panel";
  section.innerHTML = `
    <h2>Test push on this device</h2>
    <p class="add-intro">Use the device token with Apple’s Push Notifications Console.</p>
    <div class="field" hidden>
      <label for="apns-test-token">Device token</label>
      <input id="apns-test-token" type="text" readonly autocomplete="off" spellcheck="false">
    </div>
    <p class="add-intro" role="status" hidden></p>
    <button class="primary-button" type="button">Enable push for testing</button>
  `;

  const field = section.querySelector(".field");
  const token = section.querySelector("#apns-test-token");
  const status = section.querySelector("[role=status]");
  const enable = section.querySelector("button");
  let listening = false;

  function report(message) {
    status.textContent = message;
    status.hidden = false;
    enable.disabled = false;
  }

  token.addEventListener("focus", () => token.select());
  enable.addEventListener("click", async () => {
    enable.disabled = true;
    field.hidden = true;
    token.value = "";
    status.textContent = "Registering with Apple…";
    status.hidden = false;
    try {
      if (!listening) {
        const registration = await push.addListener("registration", ({ value }) => {
          token.value = value;
          field.hidden = false;
          report("Device token ready to copy.");
        });
        try {
          await push.addListener("registrationError", () => {
            report("Apple couldn’t register this device for push. Check the connection and try again.");
          });
        } catch (error) {
          await registration.remove();
          throw error;
        }
        listening = true;
      }
      const { receive } = await push.requestPermissions();
      if (receive !== "granted") {
        report("Allow Eldstad notifications in Settings, then try again.");
        return;
      }
      await push.register();
      enable.disabled = false;
    } catch {
      report("Push setup couldn’t start. Try again.");
    }
  });

  document.querySelector("main").append(section);
}
