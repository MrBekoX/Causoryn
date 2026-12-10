using Shop;
var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
app.MapGroup("/orders").MapOrderEndpoints();
app.MapGroup("/invoices").MapOrderEndpoints();
app.Run();
