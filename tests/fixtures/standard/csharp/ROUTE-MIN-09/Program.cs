var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
app.Map("/any", () => "any");
app.MapFallback(() => "fallback");
app.Run();
