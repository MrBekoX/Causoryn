using Shop;
var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
Routes.Map(app);
app.Run();
