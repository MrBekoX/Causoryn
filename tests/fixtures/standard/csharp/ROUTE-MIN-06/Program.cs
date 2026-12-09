var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
string Hello() => "hello";
app.MapGet("/hello", Hello);
app.Run();
