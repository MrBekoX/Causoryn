using System.Globalization;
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
    /**
     * `E` = projects that build and run a host, `M` = projects that hold a framework-bound `MapControllers`-family
     * call, counted separately. Null for one application (E <= 1 and M <= 1); otherwise the names of the projects.
     */
    private static string? MultiAppNames(MinimalRouteScope scope, MvcConfiguration mvc)
    {
        var hosts = mvc.HostBuilderProjects.Intersect(mvc.HostRunProjects, StringComparer.Ordinal).ToList();
        var mappers = scope.Registrations.Where(r => r.IsControllerMap && r.SemanticBasis)
            .Select(r => r.Entry.OwnerPath ?? string.Empty).Distinct(StringComparer.Ordinal).ToList();
        if (hosts.Count <= 1 && mappers.Count <= 1)
        {
            return null;
        }

        var names = hosts.Concat(mappers).Distinct(StringComparer.Ordinal).OrderBy(n => n, StringComparer.Ordinal)
            .Select(n => n.Length == 0 ? "(no project)" : n);
        return CapText(string.Join(", ", names.Take(6)));
    }

    private static (List<ControllerMountPlan> Mounts, List<string> Warnings) PlanControllerMounts(MinimalRouteScope scope, MvcConfiguration mvc)
    {
        var warnings = new List<string>();
        if (mvc.Conventions.Count > 0)
        {
            warnings.Add(
                $"Controller routes not modeled: MVC application model conventions are configured ({CapText(string.Join("; ", mvc.Conventions.Take(3)))}); a convention can rewrite any route template, so no controller endpoint is emitted");
            return (new List<ControllerMountPlan>(), warnings);
        }

        var apps = MultiAppNames(scope, mvc);
        if (apps is not null)
        {
            // The mounts and the options are per application (each has its own endpoint builder and IOptions<MvcOptions>);
            // the set does not say which controllers belong to which application, so a second mount or a second
            // value for the Async suffix cannot be attributed.
            var distinct = scope.ControllerMounts.Count + (scope.UnreadableControllerMaps > 0 ? 1 : 0);
            if (distinct > 1)
            {
                warnings.Add(
                    $"Controller routes not modeled: the analysis set holds several web applications ({apps}) whose MapControllers calls mount the controllers at {distinct.ToString(CultureInfo.InvariantCulture)} different places, and the set does not say which application serves which controller, so no controller endpoint is emitted");
                return (new List<ControllerMountPlan>(), warnings);
            }

            if (mvc.WritesAsyncSuffix && mvc.AsyncSuffix != AsyncSuffixMode.Unreadable)
            {
                mvc.AsyncSuffix = AsyncSuffixMode.Unreadable;
                mvc.AsyncSuffixReason = $"MvcOptions.SuppressAsyncSuffixInActionNames is written in a set with several web applications ({apps}), and the option is per application";
            }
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
