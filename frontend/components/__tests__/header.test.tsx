import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Header } from "../header";

const mockUsePathname = vi.fn();
const mockUseFeatureFlag = vi.hoisted(() => vi.fn(() => false));

vi.mock("@/lib/featureFlags", () => ({
  useFeatureFlag: mockUseFeatureFlag,
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mockUsePathname(),
  useRouter: () => ({
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
}));

vi.mock("next/link", () => ({
  default: ({ children, href, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; children: React.ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("../BackendHealthCompact", () => ({
  default: () => <div data-testid="backend-health-widget">Backend Health</div>,
}));

vi.mock("../ui/mobile-menu", () => ({
  MobileMenu: () => <div data-testid="mobile-menu" />,
}));

vi.mock("../theme-toggle", () => ({
  ThemeToggle: () => <div data-testid="theme-toggle" />,
}));

vi.mock("../currency-toggle", () => ({
  CurrencyToggle: () => <div data-testid="currency-toggle" />,
}));

vi.mock("../wallet/ConnectWalletButton", () => ({
  ConnectWalletButton: () => <div data-testid="connect-wallet-button" />,
}));

vi.mock("../language-switcher", () => ({
  LanguageSwitcher: () => <div data-testid="language-switcher" />,
}));

vi.mock("../layout/NotificationBell", () => ({
  NotificationBell: () => <div data-testid="notification-bell" />,
}));

describe("Header", () => {
  beforeEach(() => {
    mockUsePathname.mockReturnValue("/");
  });

  it("does not render the backend health widget on public pages", () => {
    render(<Header />);

    expect(screen.queryByTestId("backend-health-widget")).not.toBeInTheDocument();
  });

  it("only exposes governance navigation when the feature flag is enabled", () => {
    const { rerender } = render(<Header />);
    expect(screen.queryByRole("link", { name: "Governance" })).not.toBeInTheDocument();

    mockUseFeatureFlag.mockReturnValue(true);
    rerender(<Header />);

    expect(screen.getByRole("link", { name: "Governance" })).toHaveAttribute(
      "href",
      "/governance",
    );
  });
});
