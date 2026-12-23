package demo;

import demo.events.Bus;

@RestController
@RequestMapping("/users")
public class UserController {
  private final UserRepository repo;
  private final Bus bus;

  @GetMapping("/{id}")
  public User get(String id) {
    return repo.findById(id);
  }

  @PostMapping
  public User create(User user) {
    bus.on("user.created", this::created);
    return repo.save(user);
  }

  @RequestMapping(value = "/search", method = RequestMethod.GET)
  public Object search(String name) {
    // "SELECT * FROM ignored_in_a_comment"
    return jdbc.query("SELECT * FROM users " + "WHERE name = ?", name);
  }

  void created(Object event) {
    jdbc.update("INSERT INTO audit (kind) VALUES (?)", "created");
  }
}
