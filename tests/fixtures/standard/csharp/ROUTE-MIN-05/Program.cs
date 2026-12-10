var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
app.MapMethods("/echo", new[] { "GET", "POST" }, () => "echo");
app.MapMethods("/probe", new[] { HttpMethods.Head, HttpMethods.Options }, () => "probe");
app.Run();
