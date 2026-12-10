var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
app.MapGet("/", () => "root");
var g = app.MapGroup("/g");
g.MapGet("", () => "group root");
app.Run();
