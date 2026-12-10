using Shop;
var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
app.MapGet("/orders", OrderHandlers.List);
app.MapGet("/orders/{id}", OrderHandlers.Get);
app.MapPost("/orders", OrderHandlers.Create);
app.Run();
