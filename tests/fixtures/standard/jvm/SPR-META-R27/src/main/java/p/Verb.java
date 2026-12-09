package p;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import org.springframework.web.bind.annotation.*;

@Target({ElementType.METHOD, ElementType.TYPE, ElementType.ANNOTATION_TYPE})
@Retention(RetentionPolicy.RUNTIME)
@Base("/v")
public @interface Verb {
  @AliasFor(annotation = Base.class, attribute = "value") String[] value() default {};
  @AliasFor(annotation = RequestMapping.class, attribute = "method") RequestMethod[] method() default {};
}
