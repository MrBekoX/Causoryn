package p;
import jakarta.ws.rs.*;

@Path("/users")
public interface BaseApi {
  @GET
  String list();
}
