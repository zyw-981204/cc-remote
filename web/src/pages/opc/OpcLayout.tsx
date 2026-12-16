import { NavLink, Outlet } from "react-router-dom";

/** OPC 子区域的 layout：顶部一行 sub-nav 切 4 块，下面 Outlet 渲子页面。 */
export function OpcLayout() {
  return (
    <div className="flex h-full flex-col">
      <nav className="sticky top-0 z-10 flex items-center gap-1 overflow-x-auto whitespace-nowrap border-b border-zinc-800 bg-zinc-950/95 px-4 py-2 backdrop-blur">
        <span className="mr-3 hidden text-xs uppercase tracking-wide text-zinc-500 md:inline">
          one-person company
        </span>
        <SubLink to="/opc">Products</SubLink>
        <SubLink to="/opc/decisions">Decisions</SubLink>
        <SubLink to="/opc/lessons">Lessons</SubLink>
        <SubLink to="/opc/proposals">Proposals</SubLink>
      </nav>
      <div className="flex-1 overflow-auto">
        <Outlet />
      </div>
    </div>
  );
}

function SubLink({ to, children }: { to: string; children: React.ReactNode }) {
  return (
    <NavLink
      to={to}
      end={to === "/opc"}
      className={({ isActive }) =>
        "inline-flex min-h-11 items-center rounded px-4 text-sm md:min-h-0 md:px-2 md:py-1 md:text-xs " +
        (isActive
          ? "bg-zinc-800 text-zinc-100"
          : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200")
      }
    >
      {children}
    </NavLink>
  );
}
