package p;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import jakarta.ws.rs.*;

@Path("/users")
public class Users implements Api {
  public String a(List<String> q) { return ""; }
  public String b(Optional<String> q) { return ""; }
  public String c(UUID id) { return ""; }
  public String d(String s) { return ""; }
}
