using Shop;
var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
var handlers = new ReportHandlers();
app.MapGet("/reports", handlers.List);
app.MapPost("/reports", handlers.Create);
app.Run();
