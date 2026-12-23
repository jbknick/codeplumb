using Shop;

var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();
var todos = app.MapGroup("/todos");
todos.MapGet("/", TodoHandlers.List);
todos.MapPost("/{id}", (int id) => Results.Ok());
app.MapGet("/health", () => "ok");
var api = app.MapGroup("/api");
var v1 = api.MapGroup("/v1");
v1.MapGet("/status", TodoHandlers.List);
app.Run();
