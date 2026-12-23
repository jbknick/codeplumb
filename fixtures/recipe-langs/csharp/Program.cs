using Shop;

var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
var todos = app.MapGroup("/todos");
todos.MapGet("/", TodoHandlers.List);
todos.MapPost("/{id}", (int id) => Results.Ok());
app.MapGet("/health", () => "ok");
app.Run();
