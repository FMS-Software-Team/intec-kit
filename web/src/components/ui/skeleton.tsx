export function DashboardSkeleton() {
  return (
    <div className="flex h-full animate-pulse">
      <div className="hidden w-60 shrink-0 border-r border-line bg-panel p-4 lg:block">
        <div className="h-8 w-36 rounded-md bg-panel-2" />
        <div className="mt-6 space-y-2">
          <div className="h-8 rounded-md bg-panel-2" />
          <div className="h-8 rounded-md bg-panel-2/70" />
          <div className="h-8 rounded-md bg-panel-2/70" />
          <div className="h-8 rounded-md bg-panel-2/70" />
        </div>
      </div>
      <div className="flex-1 p-6">
        <div className="h-8 w-48 rounded-md bg-panel" />
        <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="h-20 rounded-lg border border-line bg-panel" />
          <div className="h-20 rounded-lg border border-line bg-panel" />
          <div className="h-20 rounded-lg border border-line bg-panel" />
          <div className="h-20 rounded-lg border border-line bg-panel" />
        </div>
        <div className="mt-6 h-52 rounded-lg border border-line bg-panel" />
      </div>
    </div>
  );
}
