var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
var api = app.MapGroup("/api");
api.MapGet("/ping", () => "pong");
api.MapPost("/orders", () => "created");
app.MapGet("/health", () => "ok");
app.Run();
