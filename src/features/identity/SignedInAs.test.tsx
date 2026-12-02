// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { SignedInAs } from "./SignedInAs";

afterEach(cleanup);

it("says who is signed in, except in a build for servers people run themselves", () => {
  const viewer = "ab".repeat(32);
  const { unmount } = render(
    <SignedInAs
      viewer={viewer}
      name="Ada"
      hint="Is this you?"
      selfHosted={false}
    />,
  );
  expect(screen.getByText(/Signed in as/)).toBeVisible();
  expect(screen.getByText("Is this you?")).toBeVisible();
  unmount();
  const { container } = render(
    <SignedInAs viewer={viewer} name="Ada" hint="Is this you?" selfHosted />,
  );
  expect(container).toBeEmptyDOMElement();
});
