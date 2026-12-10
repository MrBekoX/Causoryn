var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
app.MapGet("/items", () => "list");
app.MapPost("/items", () => "create");
app.MapPut("/items/{id}", (int id) => "update");
app.MapDelete("/items/{id}", (int id) => "delete");
app.MapPatch("/items/{id}", (int id) => "patch");
app.Run();
