namespace Shop;

public static class Routes
{
    public static void Map(WebApplication app)
    {
        app.MapGet("/one", () => "1");
        app.MapGet("/two/{id}", Two);
    }
    private static string Two(int id) => "2";
}
