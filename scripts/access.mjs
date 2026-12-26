// A refusal from the Worker means the anonymous request got past Access.
export async function accessDenied(response) {
  if (response.status === 302) {
    const login = URL.parse(response.headers.get("location"));
    return (
      login?.protocol === "https:" &&
      login.hostname.endsWith(".cloudflareaccess.com")
    );
  }
  return (
    [401, 403].includes(response.status) &&
    (await response.text()).trim() !== "Request refused"
  );
}
