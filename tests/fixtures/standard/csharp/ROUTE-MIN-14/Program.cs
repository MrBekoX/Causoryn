using Shop;
var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
var group = app.MapGroup("/orders");
group.MapGet("/", OrderHandlers.List);
group.MapPost("/", OrderHandlers.Create);
app.Run();
