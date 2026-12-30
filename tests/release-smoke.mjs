import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, cp, symlink, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("../", import.meta.url));
const work = await mkdtemp(path.join(os.tmpdir(), "jobagent-smoke-"));
let child;
let browser;
let submissions = 0;
const fixture = createServer((req, res) => {
  res.setHeader("Content-Type", "text/html");
  if (req.method === "POST") { submissions++; req.resume(); res.end("<h1>Thank you for your application</h1>"); return; }
  if (req.url.startsWith("/fixture/jobs/")) {
    res.end('<form id="application-form"><label for="first_name">First Name*</label><input id="first_name" aria-required="true"><label for="email">Email*</label><input id="email" aria-required="true"><label id="sponsor-text" for="sponsor">Do you require sponsorship?</label><input id="sponsor" role="combobox" aria-required="true" aria-labelledby="sponsor-text"><label for="resume">Resume</label><input id="resume" type="file" required><button type="submit">Submit application</button></form>'); return;
  }
  if (req.url.endsWith("/application")) {
    res.end('<div id="form" role="tabpanel"><label for="_systemfield_name">Name</label><input id="_systemfield_name" required><label for="_systemfield_email">Email</label><input id="_systemfield_email" type="email" required><fieldset><legend>When can you start?</legend><label><input type="radio" name="start">Immediately</label></fieldset><label for="_systemfield_resume">CV</label><input type="file" id="_systemfield_resume" required><button type="submit">Submit application</button></div>'); return;
  }
  const extras = req.url === "/blocked" ? '<label>Government ID<input name="identity" required></label>' : req.url === "/captcha" ? '<div class="h-captcha">Verify you are human</div>' : "";
  const cv = req.url === "/no-cv" ? "" : '<label>Resume<input name="resume" type="file" required></label>';
  res.end('<h1>Job Application</h1><form method="post" enctype="multipart/form-data"><label>First name<input name="first" required></label><label>Email<input type="email" name="email" required></label><label>Expected CTC<input name="ctc" required></label>' + extras + cv + '<button type="submit">Submit</button></form>');
});
fixture.listen(0, "127.0.0.1");
await once(fixture, "listening");

async function launchBrowser() {
  for (const channel of [undefined, "chrome", "msedge"]) {
    try { return await chromium.launch({ headless: true, channel }); } catch {}
  }
  throw Error("No browser installed. Run npx playwright install chromium.");
}
try {
  for (const entry of ["scripts", "config/profile.example.json"]) {
    await cp(path.join(root, entry), path.join(work, entry), { recursive: true });
  }
  await symlink(path.join(root, "node_modules"), path.join(work, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const helpers = await import(pathToFileURL(path.join(work, "scripts/copilot-helpers.mjs")));
  const { discoverJobs } = await import(pathToFileURL(path.join(work, "scripts/discover.mjs")));
  const example = helpers.loadProfile();
  const profile = { ...example, fullName: "Synthetic Candidate", email: "candidate@fixture.invalid", city: "Bengaluru", country: "India",
    preferences: { ...example.preferences, indiaOnly: true, searchLocation: "Bengaluru, India", searchKeywords: ["Engineer"], expectedCtc: "INR 18 LPA", currentCtc: "INR 12 LPA" } };
  const today = new Date().toISOString();
  const hits = ["Bengaluru, India", "Pune, India", "Berlin, Germany", "Remote"].map((location, index) =>
    ({ company: { display_name: "Example Employer" }, location: { display_name: location }, title: "Engineer", created: today, redirect_url: "https://example.invalid/" + index }));
  const discovery = await discoverJobs({ profile, env: { ADZUNA_APP_ID:"fixture", ADZUNA_APP_KEY:"fixture", ADZUNA_COUNTRY:"in" },
    async fetchImpl(url) {
      if (!url.startsWith("https://api.adzuna.com")) return {};
      const request = new URL(url);
      assert.equal(request.pathname,"/v1/api/jobs/in/search/1");
      assert.equal(request.searchParams.get("where"),"Bengaluru");
      return { results: hits };
    },
  });
  assert.equal(discovery.addedCount, 2);
  assert.equal(helpers.pickAnswerForQuestion("Current CTC", {}, profile), "INR 12 LPA");
  assert.equal(helpers.pickAnswerForQuestion("Expected CTC", {}, profile), "INR 18 LPA");
  assert.equal(helpers.pickAnswerForQuestion("Government ID", {}, profile), "");
  helpers.saveTracker([]);

  const bootstrap = "import { chromium } from 'playwright';\n" +
    "const launch = chromium.launchPersistentContext.bind(chromium);\n" +
    "chromium.launchPersistentContext = async (dir, opts) => { const context = await launch(dir, { ...opts, headless: true }); " +
    "await context.route('**/*', async route => { const request = route.request(); if (!['1.1.1.1','job-boards.greenhouse.io','jobs.ashbyhq.com'].includes(new URL(request.url()).hostname)) return route.abort(); const response = await fetch(" +
    JSON.stringify("http://127.0.0.1:" + fixture.address().port) +
    " + new URL(request.url()).pathname, { method:request.method() }); await route.fulfill({status:response.status,contentType:'text/html',body:await response.text()}); }); return context; };\n" +
    "await import('./scripts/server.mjs');";
  await writeFile(path.join(work, "bootstrap.mjs"), bootstrap);
  const reserved = createServer().listen(0, "127.0.0.1");
  await once(reserved, "listening");
  const port = reserved.address().port;
  await new Promise(resolve => reserved.close(resolve));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|windir|temp|tmp|home|userprofile|appdata|localappdata|playwright_browsers_path|programfiles.*)$/i.test(key)));
  child = spawn(process.execPath, ["bootstrap.mjs"], { cwd: work, env: { ...env, HOST:"127.0.0.1", JOB_COPILOT_PORT:String(port), AUTO_APPLY_ORIGINS:"https://1.1.1.1" }, stdio:["ignore","pipe","inherit"] });
  await Promise.race([once(child.stdout, "data"), once(child, "exit").then(() => { throw Error("Server exited before startup"); })]);
  const base = "http://127.0.0.1:" + port;
  async function api(route, body, status = 200) {
    const response = await fetch(base + route, { signal: AbortSignal.timeout(90000),
      ...(body === undefined ? {} : { method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body) }) })
      .catch(error => { throw new Error(route + " did not respond: " + error.message, { cause: error }); });
    assert.equal(response.status, status, route + " " + (response.status === status ? "" : await response.text()));
    return response;
  }
  assert.equal((await (await api("/api/data")).json()).profile.fullName, "");
  browser = await launchBrowser();
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const browserErrors = [];
  page.on("pageerror", e => browserErrors.push(e.message));
  page.on("dialog", dialog => dialog.accept());
  const landing = await page.goto(base);
  assert.match(landing.headers()["content-security-policy"], /frame-ancestors 'none'/);
  assert.equal(landing.headers()["x-content-type-options"],"nosniff");
  const unrelated = await fetch(base+"/api/add-job",{method:"POST",headers:{"Content-Type":"application/json",Origin:"https://example.invalid"},body:"{}"});
  assert.equal(unrelated.status,403);
  const clip = {company:"Fixture Employer",title:"Fixture role",applyUrl:"https://example.invalid/role"};
  await page.goto(base+"?capture#clip="+encodeURIComponent(JSON.stringify(clip)));
  assert.equal(await page.locator('#add-form [name="title"]').inputValue(),clip.title);
  assert.equal((await (await api("/api/data")).json()).jobs.length,0);
  await page.goto(base+"?dashboard");
  for (const name of ["Applied Roles", "Ready Queue", "Insights", "Add Job", "My Profile", "Settings", "My Profile", "Edit Profile"]) {
    await page.getByRole("button", { name, exact:true }).click();
  }
  await page.locator('input[name="fullName"]').fill(profile.fullName);
  await page.locator('input[name="email"]').fill(profile.email);
  await page.locator('input[name="city"]').fill(profile.city);
  await page.locator('input[name="country"]').fill(profile.country);
  await page.locator('input[name="expectedCtc"]').fill(profile.preferences.expectedCtc);
  await page.locator('input[name="currentCtc"]').fill(profile.preferences.currentCtc);
  await page.locator('input[name="indiaOnly"]').check();
  const saving = page.waitForResponse(response => response.url().endsWith("/api/profile"));
  await page.getByRole("button", { name:"Save Profile", exact:true }).click();
  assert.ok((await saving).ok());
  const saved = JSON.parse(await readFile(path.join(work,"config/profile.json"),"utf8"));
  assert.equal(saved.location,"Bengaluru, India");
  assert.equal(saved.preferences.indiaOnly,true);
  const { job } = await (await api("/api/add-job", { title:"Engineer", company:"Example Employer", applyUrl:"https://1.1.1.1/blocked" })).json();
  const mail = { jobId:job.id, to:"recruiter@fixture.invalid", subject:"Fixture mail", body:"Fixture draft", attachment:"master" };
  assert.match((await (await api("/api/email-apply", mail, 400)).json()).error, /confirm/i);
  assert.match((await (await api("/api/email-apply", {...mail, dryRun:true}, 400)).json()).error, /CV/);
  assert.equal((await (await api("/api/tailor",{id:job.id})).json()).ok,true);
  const {job:captcha} = await (await api("/api/add-job",{title:job.title, company:job.company,applyUrl:"https://1.1.1.1/captcha"})).json();
  const {job:eligible} = await (await api("/api/add-job",{title:"Complete fixture",company:"Test Fixture",applyUrl:"https://1.1.1.1/complete"})).json();
  const {job:noCv} = await (await api("/api/add-job",{title:"No CV field fixture",company:"Test Fixture",applyUrl:"https://1.1.1.1/no-cv"})).json();
  await page.reload();
  await page.getByRole("button", { name:"Ready Queue", exact:true }).click();
  for (const item of [job, captcha, eligible, noCv]) {
    await page.locator('[data-cv-select="' + item.id + '"]').check();
  }
  const batchResponse = page.waitForResponse(response => response.url().endsWith("/api/tailor-pdf/batch"), { timeout: 90000 });
  await page.getByRole("button", { name:"Generate CVs (4/10)", exact:true }).click();
  const { results } = await (await batchResponse).json();
  assert.equal(results.length,4);
  for (const item of results) assert.equal(item.ok,true,JSON.stringify(item));
  assert.equal(new Set(results.map(item=>item.fileName)).size,4);
  assert.equal(submissions,0);
  const pdfFor = item => results.find(result => result.id === item.id).fileName;
  const pdf = results.find(item => item.id === job.id);
  assert.match(Buffer.from(await (await api("/api/cv/" + encodeURIComponent(pdf.fileName))).arrayBuffer()).subarray(0,5).toString(), /%PDF-/);
  assert.ok((await (await api("/api/email-apply",{...mail, attachment:"tailored", dryRun:true})).json()).attachedCv.endsWith(".pdf"));
  const result = await (await api("/api/autofill", {id:job.id})).json();
  assert.equal(result.submitted,false);
  assert.equal(result.uploaded,false);
  await api("/api/autofill", {id:job.id, approvedFile:pdf.fileName}, 409);
  assert.equal(submissions,0);
  assert.ok(result.filledFields.includes("Expected CTC"));
  assert.ok(result.requiredFields.includes("Government ID"));
  assert.equal(helpers.loadTracker().find(item=>item.id===job.id).status,"Ready to Apply");
  const auto = (item, approvedFile = pdfFor(item)) => ({ id:item.id, autoSubmit:true, confirmed:true, approvedFile });
  const approve = (item, fileName = pdfFor(item)) => api("/api/tailor-pdf/approve", { id:item.id, fileName });
  await api("/api/autofill", auto(job), 409);
  await api("/api/tailor-pdf/approve", { id:job.id, fileName:pdfFor(captcha) }, 409);
  const approving = page.waitForResponse(response => response.url().endsWith("/api/tailor-pdf/approve"));
  await page.locator('[data-cv-approval="' + job.id + '"]').click();
  assert.ok((await approving).ok());
  await page.locator('[data-auto="' + job.id + '"]').waitFor();
  const filling = page.waitForResponse(response => response.url().endsWith("/api/autofill"));
  await page.locator('[data-fill="' + job.id + '"]').click();
  const prefilled = await (await filling).json();
  assert.equal(prefilled.uploaded,true,JSON.stringify(prefilled));
  assert.equal(prefilled.attempted,false);
  assert.equal(prefilled.submitted,false);
  assert.ok(prefilled.requiredFields.includes("Government ID"));
  assert.ok(!prefilled.requiredFields.includes("Resume"));
  assert.equal(submissions,0);
  assert.equal(helpers.loadTracker().find(item=>item.id===job.id).status,"Ready to Apply");
  const blocked = await (await api("/api/autofill", auto(job))).json();
  assert.ok(blocked.requiredFields.includes("Government ID"));
  assert.equal(blocked.attempted,false);
  await approve(captcha);
  const gated = await (await api("/api/autofill", auto(captcha))).json();
  assert.equal(gated.filled,0);
  assert.equal(gated.attempted,false);
  const manualGate = await (await api("/api/autofill",{id:captcha.id,approvedFile:pdfFor(captcha)})).json();
  assert.equal(manualGate.filled,0);
  assert.equal(manualGate.uploaded,false);
  assert.equal(manualGate.attempted,false);
  assert.equal(submissions,0);
  await approve(noCv);
  const noAttachment = await (await api("/api/autofill", auto(noCv))).json();
  assert.equal(noAttachment.attempted,false);
  assert.match(noAttachment.blockedReason,/upload field/);
  const manualAttachment = await (await api("/api/autofill",{id:noCv.id,approvedFile:pdfFor(noCv)})).json();
  assert.equal(manualAttachment.uploaded,false);
  assert.equal(manualAttachment.attempted,false);
  assert.match(manualAttachment.blockedReason,/upload field/);
  await api("/api/autofill",{id:eligible.id,autoSubmit:true},403);
  await approve(eligible);
  await api("/api/tailor-pdf/approve", { id:eligible.id, fileName:pdfFor(eligible), revoke:true });
  await api("/api/autofill", auto(eligible), 409);
  await approve(eligible);
  const replacement = await (await api("/api/tailor-pdf", {id:eligible.id})).json();
  assert.notEqual(replacement.fileName,pdfFor(eligible));
  await api("/api/autofill", auto(eligible), 409);
  await api("/api/autofill", auto(eligible, replacement.fileName), 409);
  const cvPath = path.join(helpers.TAILORED_DIR,replacement.fileName);
  const expectedCv = await readFile(cvPath);
  await approve(eligible, replacement.fileName);
  await writeFile(cvPath,Buffer.concat([expectedCv, Buffer.from("synthetic tamper")]));
  await api("/api/autofill", auto(eligible, replacement.fileName), 409);
  await api("/api/autofill", {id:eligible.id, approvedFile:replacement.fileName}, 409);
  await writeFile(cvPath,expectedCv);
  assert.equal(submissions,0);
  const submitted = await (await api("/api/autofill", auto(eligible, replacement.fileName))).json();
  assert.equal(submitted.submitted,true,JSON.stringify(submitted));
  assert.equal(submitted.uploaded,true);
  assert.equal(submissions,1);
  assert.equal(helpers.loadTracker().find(item=>item.id===eligible.id).status,"Awaiting Response");
  await api("/api/autofill",{id:eligible.id,autoSubmit:true,confirmed:true},409);
  assert.equal(submissions,1);
  const examples = [
    {host:"https://job-boards.greenhouse.io/fixture/jobs/1",fields:["First Name*","Email*"],pending:["Do you require sponsorship?","Resume"]},
    {host:"https://jobs.ashbyhq.com/fixture/12345678-1234-4567-8123-123456789abc",fields:["Name","Email"],pending:["When can you start?","CV"]},
  ];
  for (const example of examples) {
    const {job:hosted}=await (await api("/api/add-job",{title:"Hosted form fixture",company:"Test Fixture",applyUrl:example.host})).json();
    const result = await (await api("/api/autofill",{id:hosted.id})).json();
    assert.equal(result.attempted,false);
    for (const label of example.fields) assert.ok(result.filledFields.includes(label),JSON.stringify(result));
    for (const label of example.pending) assert.ok(result.requiredFields.includes(label),JSON.stringify(result));
    await api("/api/autofill",{id:hosted.id,autoSubmit:true,confirmed:true},403);
  }
  for (const href of ["https://in.indeed.com/viewjob","https://www.naukri.com/job-listings-fixture"]) {
    const {job:board}=await (await api("/api/add-job",{title:"Manual board fixture",company:"Test Fixture",applyUrl:href})).json();
    await api("/api/autofill",{id:board.id},403);
  }
  assert.equal(submissions,1);
  await api("/api/status",{id:job.id,status:"Interview",interviewAt:"2027-01-15T15:00:00Z"});
  assert.match(await (await api("/api/calendar-all.ics")).text(), /BEGIN:VEVENT/);
  const exported = await api("/api/backup");
  assert.match(exported.headers.get("content-disposition"), /attachment.*job-tracker\.json/);
  const backup = await exported.json();
  assert.deepEqual(Object.keys(backup).sort(), ["jobs", "version"]);
  assert.ok(backup.jobs.some(row => row.id === job.id && row.status === "Interview"));
  const original = helpers.loadTracker();
  const incoming = { id: "new-role", title: "Assistant", company: "Example Shop", status: "Ready to Apply" };
  const restore = { version: 1, jobs: [backup.jobs[0], incoming] };
  const preview = await (await api("/api/import", restore)).json();
  assert.deepEqual(preview, { ok: true, dryRun: true, added: 1, duplicates: 1 });
  for (const payload of ["{", " ".repeat(10 * 1024 * 1024 + 1) + JSON.stringify(restore)]) {
    const invalid = await fetch(base + "/api/import?dryRun=false", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: payload,
    });
    assert.equal(invalid.status, 400);
  }
  await api("/api/import?dryRun=false", { version: 1, jobs: [incoming, {}] }, 400);
  assert.deepEqual(helpers.loadTracker(), original);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const download = page.waitForEvent("download");
  await page.getByText("Export Backup", { exact: true }).click();
  const backupPath = await (await download).path();
  assert.deepEqual(JSON.parse(await readFile(backupPath, "utf8")), backup);
  const choose = page.waitForEvent("filechooser");
  await page.getByText("Import Backup", { exact: true }).click();
  await (await choose).setFiles({ name: "jobs.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(restore)) });
  await page.getByText("Imported 1 job. Skipped 1 duplicate.", { exact: true }).waitFor();
  assert.deepEqual(helpers.loadTracker(), [...original, incoming]);
  assert.equal((await (await api("/api/import?dryRun=false", restore)).json()).added, 0);
  assert.deepEqual(browserErrors,[]);
  console.log("Fresh dashboard, India discovery, batch CV approval, exact CV upload, review-only prefill, opt-in auto-apply, Greenhouse and Ashby handoff, challenge holds, email preview, PDF and calendar smoke passed.");
} finally {
  if (browser) await browser.close();
  if (child?.exitCode === null && child.signalCode === null) {
    const exited = once(child,"exit");
    child.kill('SIGINT');
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 10000);
    try { await exited; } finally { clearTimeout(killTimer); }
  }
  await new Promise(resolve => fixture.close(resolve));
  await rm(work,{recursive:true,force:true,maxRetries:5,retryDelay:300});
}
