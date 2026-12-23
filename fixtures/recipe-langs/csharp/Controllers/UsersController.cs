namespace Shop.Controllers;

[ApiController]
[Route("api/users")]
public class UsersController : ControllerBase
{
    [HttpGet("{id}")]
    public IActionResult Get(int id)
    {
        var user = db.Query(@"SELECT * FROM users WHERE id = @id");
        return Ok(user);
    }

    [HttpPost]
    public IActionResult Create(string table)
    {
        db.Execute("INSERT INTO users(name) VALUES(@name)");
        db.Execute($"DELETE FROM {table} WHERE id = 1");
        bus.Subscribe("user.created", OnCreated);
        return Ok();
    }

    private void OnCreated()
    {
    }
}
