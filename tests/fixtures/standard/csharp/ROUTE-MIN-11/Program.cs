var builder = WebApplication.CreateBuilder(args);
builder.Services.AddAuthorization();
var app = builder.Build();
app.MapGet("/secure", () => "secret").WithName("Secure").RequireAuthorization();
app.MapPost("/open", () => "open").AllowAnonymous();
app.Run();
