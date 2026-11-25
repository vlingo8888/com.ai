import { revalidatePath } from "next/cache";
import { TodoForm } from "./todo-form";

let lastInline = "inline action not run";

export default function Page() {
  // Closed over by the inline action below: travels through the browser sealed (encrypted)
  const secret = "closure-secret-value";
  async function runInline() {
    "use server";
    lastInline = `inline action saw ${secret.length} chars`;
    revalidatePath("/");
  }
  return (
    <main>
      <h1>Todos</h1>
      <TodoForm />
      <form action={runInline}>
        <button id="inline" type="submit">Run inline</button>
      </form>
      <p id="inline-result">{lastInline}</p>
    </main>
  );
}
