package p;
import java.util.List;
import java.util.Optional;
import jakarta.ws.rs.*;

@Path("/users")
public class Users extends BaseResource {
  @Override
  public String search(List<String> tags) { return "users"; }

  @Override
  @Produces("text/plain")
  public String find(Optional<String> q) { return "users"; }
}
