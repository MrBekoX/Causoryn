var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
const string Base = "/svc";
app.MapGet("plain", () => "plain");
app.MapGet(Base + "/status", () => "status");
app.MapGet($"{Base}/info", () => "info");
app.Run();
