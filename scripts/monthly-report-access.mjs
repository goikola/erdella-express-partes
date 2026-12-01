import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const opts = () => ({ redirect: "error", signal: AbortSignal.timeout(30000) });
const graph = "https://graph.microsoft.com/v1.0";
export const reportMailScope = "offline_access https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.Send";

function required(env, name) {
  if (!env[name]) throw new Error(`Falta configurar ${name}.`);
  return env[name];
}

export async function connectReportDatabase(env = process.env, http = fetch) {
  const refresh = required(env, "FIREBASE_REPORT_REFRESH_TOKEN");
  const uid = required(env, "FIREBASE_REPORT_UID");
  const apiKey = "AIzaSyBjT_49FR1Fxq6kuph4n8L2SGje1WxYxJs";
  const response = await http(`https://securetoken.googleapis.com/v1/token?key=${apiKey}`, {
    ...opts(), method: "POST",
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh })
  });
  const session = await response.json().catch(() => ({}));
  const audience = (() => {
    try { return JSON.parse(Buffer.from(session.id_token.split(".")[1], "base64url").toString("utf8")).aud; }
    catch { return ""; }
  })();
  if (!response.ok || session.user_id !== uid || audience !== "partes-trabajo-erdella") {
    throw new Error(`Firebase no autorizó la identidad de informes (${response.status}).`);
  }
  const database = "https://partes-trabajo-erdella-default-rtdb.europe-west1.firebasedatabase.app";
  async function call(path, method, value) {
    const url = new URL(`${database}/${path.split("/").map(encodeURIComponent).join("/")}.json`);
    url.searchParams.set("auth", session.id_token);
    const res = await http(url, {
      ...opts(), method, headers: method === "PUT" ? { "Content-Type": "application/json" } : {},
      body: method === "PUT" ? JSON.stringify(value) : undefined
    });
    if (!res.ok) throw new Error(`Firebase no permitió ${method === "GET" ? "leer" : "guardar"} los informes (${res.status}).`);
    return res.json();
  }
  return { read: path => call(path, "GET"), write: (path, value) => call(path, "PUT", value) };
}

function encrypt(key, path, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(path));
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

function decrypt(key, path, value) {
  const data = Buffer.from(value, "base64");
  if (data.length < 29) throw new Error("La sesión de Microsoft guardada no es válida.");
  const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
  decipher.setAAD(Buffer.from(path));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
}

export async function connectPartesMail(database, app, env = process.env, http = fetch) {
  if (!["iurdana", "express", "logistica"].includes(app)) throw new Error("Aplicación de informes desconocida.");
  const tenant = required(env, "AZURE_TENANT_ID");
  const client = required(env, "AZURE_CLIENT_ID");
  const sender = required(env, "MAIL_FROM");
  if (sender !== "partes@transporteserdella.com") throw new Error("Se requiere el buzón de Partes.");
  const recipient = app === "express" ? "distribucion@erdellaexpress.com" : "iurdana@transporteserdella.com";
  if (env.MAIL_TO !== recipient) throw new Error("El destinatario no coincide con la aplicación.");
  const key = Buffer.from(required(env, "REPORT_MAIL_CACHE_KEY"), "base64");
  if (key.length !== 32) throw new Error("La clave del almacén de Microsoft no es válida.");
  const path = `monthlyReportAuth/${app}`;
  const cached = await database.read(path);
  const refresh = cached ? decrypt(key, path, cached) : required(env, "REPORT_MAIL_BOOTSTRAP_TOKEN");
  const res = await http(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
    ...opts(), method: "POST",
    body: new URLSearchParams({ client_id: client, grant_type: "refresh_token", scope: reportMailScope, refresh_token: refresh })
  });
  const session = await res.json().catch(() => ({}));
  if (!res.ok || !session.access_token || !session.refresh_token) {
    const codes = Array.isArray(session.error_codes) ? session.error_codes.filter(Number.isInteger).join(", ") : "";
    throw new Error(`Microsoft no renovó el acceso a Partes (${res.status}${codes ? `; AADSTS ${codes}` : ""}).`);
  }
  const headers = { Authorization: `Bearer ${session.access_token}` };
  const lookup = await http(`${graph}/me?$select=mail,userPrincipalName`, { ...opts(), headers });
  const profile = await lookup.json().catch(() => ({}));
  if (!lookup.ok || profile.mail?.toLowerCase() !== sender || profile.userPrincipalName?.toLowerCase() !== sender) {
    throw new Error("Microsoft no confirmó la identidad del buzón de Partes.");
  }
  // Persist the replacement before sending. Never log the credentials.
  await database.write(path, encrypt(key, path, session.refresh_token));
  return {
    async sendMail({ from, to, subject, text, attachments }) {
      if (from !== sender || to !== recipient) throw new Error("Remitente o destinatario no autorizado.");
      const body = JSON.stringify({ message: {
        subject, body: { contentType: "Text", content: text },
        toRecipients: [{ emailAddress: { address: to } }],
        attachments: attachments.map(({ filename, content }) => ({
          "@odata.type": "#microsoft.graph.fileAttachment", name: filename,
          contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          contentBytes: Buffer.from(content).toString("base64")
        }))
      }, saveToSentItems: true });
      if (Buffer.byteLength(body) > 3_900_000) throw new Error("El Excel supera el tamaño permitido para el envío directo.");
      const sent = await http(`${graph}/me/sendMail`, {
        ...opts(), method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body
      });
      if (sent.status !== 202) throw new Error(`Microsoft 365 no aceptó el mensaje (${sent.status}).`);
      return { accepted: [to], messageId: sent.headers.get("request-id") || "" };
    }
  };
}
