export async function connectReportMail(env = process.env, http = fetch) {
  const { AZURE_CLIENT_ID, AZURE_TENANT_ID, ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN, MAIL_FROM } = env;
  if (!AZURE_CLIENT_ID || !AZURE_TENANT_ID || !ACTIONS_ID_TOKEN_REQUEST_URL || !ACTIONS_ID_TOKEN_REQUEST_TOKEN || !MAIL_FROM) {
    throw new Error("Falta configurar la identidad federada de Microsoft 365 en GitHub Actions.");
  }
  const opts = { redirect: "error", signal: AbortSignal.timeout(30000) };
  const oidcUrl = new URL(ACTIONS_ID_TOKEN_REQUEST_URL);
  if (oidcUrl.protocol !== "https:") throw new Error("La identidad de GitHub requiere HTTPS.");
  oidcUrl.searchParams.set("audience", "api://AzureADTokenExchange");
  const assertionResponse = await http(oidcUrl, {
    ...opts, headers: { Authorization: `Bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}` }
  });
  if (!assertionResponse.ok) throw new Error(`GitHub no emitió la identidad (${assertionResponse.status}).`);
  const { value: assertion } = await assertionResponse.json();
  if (!assertion) throw new Error("GitHub no devolvió un token de identidad.");

  const tokenResponse = await http(`https://login.microsoftonline.com/${encodeURIComponent(AZURE_TENANT_ID)}/oauth2/v2.0/token`, {
    ...opts,
    method: "POST",
    body: new URLSearchParams({
      client_id: AZURE_CLIENT_ID,
      scope: "https://graph.microsoft.com/.default",
      grant_type: "client_credentials",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: assertion
    })
  });
  if (!tokenResponse.ok) {
    const { error_codes: codes } = await tokenResponse.json().catch(() => ({}));
    throw new Error(`Entra no autorizó el envío (${tokenResponse.status}${Array.isArray(codes) ? `; AADSTS ${codes.filter(Number.isInteger).join(", ")}` : ""}).`);
  }
  const { access_token: token } = await tokenResponse.json();
  if (!token) throw new Error("Microsoft no devolvió un token de acceso.");

  return {
    async sendMail({ from, to, subject, text, attachments }) {
      if (from !== MAIL_FROM) throw new Error("El remitente no coincide con el buzón configurado.");
      const files = attachments.map(({ filename, content }) => ({
        "@odata.type": "#microsoft.graph.fileAttachment",
        name: filename,
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        contentBytes: Buffer.from(content).toString("base64")
      }));
      const body = JSON.stringify({
        message: { subject, body: { contentType: "Text", content: text },
          toRecipients: [{ emailAddress: { address: to } }], attachments: files },
        saveToSentItems: true
      });
      if (Buffer.byteLength(body) > 3_900_000) {
        throw new Error("El Excel supera el tamaño permitido para el envío directo.");
      }
      const result = await http(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(MAIL_FROM)}/sendMail`, {
        ...opts, method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body
      });
      if (result.status !== 202) throw new Error(`Microsoft 365 no aceptó el mensaje (${result.status}).`);
      return { accepted: [to], messageId: result.headers.get("request-id") || "" };
    }
  };
}
