var router = new MiniRouter();
router.MapGet("/fake", () => "x");
var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
app.MapGet("/real", () => "real");
app.Run();

class MiniRouter
{
    public void MapGet(string path, Func<string> handler) { }
}
