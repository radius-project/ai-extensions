// The `kubectl` a test puts on a script's PATH: it sends its arguments to the
// FakeKubectl server and answers with what the server says. See
// fake-kubectl.ts.

const [url, ...args] = process.argv.slice(2);
const response = await fetch(url, {
  method: "POST",
  body: JSON.stringify(args)
});
const { code, stdout, stderr } = await response.json();
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = code;
