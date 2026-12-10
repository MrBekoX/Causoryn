using Microsoft.CodeAnalysis;

namespace Causoryn.RoslynWorker;

public static partial class WorkerAnalyzer
{
    /** `Prefix` null: the application root. `Reason`: why the endpoint is not `verified`. */
    private sealed record ControllerMountPlan(string? Prefix, bool IsVerified, string? Reason);

    /**
     * Where the controllers' attribute routes are mounted, from the `MapControllers`-family calls of the analysis set:
     * one mount per distinct readable receiver prefix (the framework's controller data source of a route group
     * carries the group's prefix, combined like RoutePatternFactory.Combine). No call at all: the application root
     * when the set is a library or has no web application entry point, otherwise `heuristic` (the application may
     * never map its controllers). A configured MVC convention can rewrite any template: no mount.
     */
    private static (List<ControllerMountPlan> Mounts, List<string> Warnings) PlanControllerMounts(MinimalRouteScope scope, MvcConfiguration mvc)
    {
        var warnings = new List<string>();
        if (mvc.Conventions.Count > 0)
        {
            warnings.Add(
                $"Controller routes not modeled: MVC application model conventions are configured ({CapText(string.Join("; ", mvc.Conventions.Take(3)))}); a convention can rewrite any route template, so no controller endpoint is emitted");
            return (new List<ControllerMountPlan>(), warnings);
        }

        if (scope.HasControllerMaps)
        {
            var mounts = scope.ControllerMounts
                .Where(mount =>
                {
                    if (!mount.Segments.Any(segment => segment.Contains("//", StringComparison.Ordinal)))
                    {
                        return true;
                    }

                    warnings.Add("Controller routes not modeled: a MapGroup prefix of a MapControllers receiver has consecutive '/' separators; the framework rejects it at registration");
                    return false;
                })
                .Select(mount =>
                {
                    string? prefix = null;
                    foreach (var segment in mount.Segments)
                    {
                        prefix = prefix is null ? segment : CombineGroupPatterns(prefix, segment);
                    }

                    return new ControllerMountPlan(prefix, mount.IsVerified,
                        mount.IsVerified ? null : "The MapControllers call or its route group receiver was not resolved to ASP.NET Core's own types by the semantic model.");
                })
                .ToList();
            return (mounts, warnings);
        }

        if (mvc.HasWebApplicationEntryPoint)
        {
            warnings.Add(
                "Controller routes are heuristic: the analysis set builds and runs a WebApplication but no MapControllers, MapControllerRoute, MapDefaultControllerRoute or MapAreaControllerRoute call is in it, so the controllers may never be mapped");
            return (new List<ControllerMountPlan> { new(null, false, "The analysed web application never calls MapControllers (or a sibling), so these controller routes may not be registered.") }, warnings);
        }

        return (new List<ControllerMountPlan> { new(null, true, null) }, warnings);
    }
}
