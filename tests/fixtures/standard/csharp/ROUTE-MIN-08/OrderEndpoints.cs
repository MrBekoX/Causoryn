namespace Shop;

public static class OrderEndpoints
{
    public static RouteGroupBuilder MapOrderEndpoints(this RouteGroupBuilder group)
    {
        group.MapGet("/", () => "list");
        group.MapGet("/{id}", (int id) => "one");
        return group;
    }
}
