// Both the submit handler and the ten-minute cron can notice pending work.
// Reserve the interval in one write so concurrent invocations share one alert.
export async function notifyReviews(env) {
  const { PUSHOVER_APP_TOKEN: token, PUSHOVER_USER_KEY: user } = env;
  if (!token || !user || env.ROLE !== "user") return;
  try {
    const time = Math.floor(Date.now() / 1000);
    const next = time + 600;
    const claim = await env.DB.prepare(
      `UPDATE review_alerts SET next_attempt=? WHERE id=1 AND next_attempt<=?
       AND EXISTS (SELECT 1 FROM requests
         WHERE state='pending' AND expires>?
         AND (created>last_sent OR last_sent<=?))`,
    )
      .bind(next, time, time, time - 86400)
      .run();
    if (!claim.meta.changes) return;

    const response = await fetch("https://api.pushover.net/1/messages.json", {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
      body: new URLSearchParams({
        token,
        user,
        title: "Gorilla Customizer",
        message: "Branding is waiting for your review.",
        url: env.PUBLIC_ORIGIN.replace(
          "https://gorilla-customizer.",
          "https://gorilla-customizer-admin.",
        ) + "/",
        url_title: "Review requests",
      }),
    });
    if (response.status === 200 && (await response.json()).status === 1) {
      await env.DB.prepare(
        "UPDATE review_alerts SET last_sent=? WHERE id=1 AND next_attempt=?",
      )
        .bind(time, next)
        .run();
    } else if ((response.status >= 400 && response.status < 500) || response.ok) {
      // Invalid credentials or exhausted quota. Avoid retrying every ten minutes.
      await env.DB.prepare(
        "UPDATE review_alerts SET next_attempt=? WHERE id=1 AND next_attempt=?",
      )
        .bind(time + 86400, next)
        .run();
      console.warn("Check the Pushover credentials and quota.");
    }
  } catch {
    // Never log the provider response, credentials or request details.
    console.warn("Review notification failed. Scheduled checks will retry.");
  }
}
