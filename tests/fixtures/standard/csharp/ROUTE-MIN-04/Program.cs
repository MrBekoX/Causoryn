var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
var v1 = app.MapGroup("/api").MapGroup("/v1");
v1.MapGet("/users", () => "users");
var admin = v1.MapGroup("/admin");
admin.MapDelete("/users/{id}", (int id) => "deleted");
app.Run();
