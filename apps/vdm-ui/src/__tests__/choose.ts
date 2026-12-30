import { fireEvent, screen } from "@testing-library/react";

/** Opens one of our lists and picks an entry, as a person does. The entry may still be loading. */
export async function choose(field: RegExp, option: RegExp) {
  const trigger = await screen.findByRole("combobox", { name: field });
  for (let attempt = 0; ; attempt++) {
    if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
    try {
      fireEvent.click(await screen.findByRole("option", { name: option }));
      return;
    } catch (error) {
      if (attempt > 2) throw error;
    }
  }
}
