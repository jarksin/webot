export async function chatApi(account, action, values = {}, method = "GET") {
  const input = {
    ...(account ? { transport: account.transport, sourceId: account.id } : {}),
    ...values,
  };
  const url = new URL(action, location.href);
  const options = { method, cache: "no-store" };
  if (method === "GET") {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(input)) {
      if (value != null && value !== "") params.set(key, String(value));
    }
    url.search = params.toString();
  } else {
    options.headers = {
      "Content-Type": "application/json",
      "X-Webot-Chat": "1",
      "X-VXPortal-Client": "1",
    };
    options.body = JSON.stringify(input);
  }
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok === false) {
    throw new Error(body.error || body.message || `请求失败 (${response.status})`);
  }
  return body;
}
