package p;

public class UserResource implements UserApi {
  public String list() { return ""; }
  public String get(String id) { return id; }
}
