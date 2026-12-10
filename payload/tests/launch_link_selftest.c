/* Host self-test for launch_link.h: the console links (a game's Play and its Game Hub), the app.link
 * request checks, and the notice request with and without its button. Build: the root Makefile's
 * test-payload. */
#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "launch_link.h"

static int has(const char *s, const char *needle) { return strstr(s, needle) != NULL; }

static const char *parse(const char *body, launch_link_req_t *r) {
    return launch_link_parse(body, strlen(body), r);
}

int main(void) {
    char uri[64], json[4096], iso[32];
    launch_link_req_t r;
    launch_link_toast_t t;

    /* Title ids: four capital letters and five digits, nothing else. */
    assert(launch_link_title_id_ok("PPSA01234"));
    assert(launch_link_title_id_ok("CUSA00900"));
    assert(!launch_link_title_id_ok("ppsa01234"));
    assert(!launch_link_title_id_ok("PPSA0123"));
    assert(!launch_link_title_id_ok("PPSA012345"));
    assert(!launch_link_title_id_ok("PPSA0123&"));
    assert(!launch_link_title_id_ok("PPSA01234&x=1") && !launch_link_title_id_ok(""));
    assert(!launch_link_title_id_ok(NULL));
    printf("✓ a title id is four capital letters and five digits\n");

    /* The links. */
    assert(launch_link_uri(uri, sizeof uri, "PPSA01234", LAUNCH_LINK_PLAY) == 22);
    assert(!strcmp(uri, "psgm:play?id=PPSA01234"));
    assert(launch_link_uri(uri, sizeof uri, "PPSA01234", LAUNCH_LINK_HUB) > 0);
    assert(!strcmp(uri, "psgamehub:main?titleId=PPSA01234"));
    assert(launch_link_uri(uri, sizeof uri, "PPSA01234\"", LAUNCH_LINK_HUB) == -1 && uri[0] == '\0');
    assert(launch_link_uri(uri, sizeof uri, "PPSA01234", 7) == -1);
    assert(launch_link_uri(uri, 22, "PPSA01234", LAUNCH_LINK_PLAY) == -1 && uri[0] == '\0');
    assert(launch_link_target("play") == LAUNCH_LINK_PLAY && launch_link_target("hub") == LAUNCH_LINK_HUB);
    assert(launch_link_target("Hub") == -1 && launch_link_target(NULL) == -1);
    printf("✓ psgm:play and psgamehub links, refused for anything but a clean title id\n");

    /* app.link requests. */
    assert(parse("{\"title_id\":\"PPSA01234\",\"target\":\"hub\"}", &r) == NULL);
    assert(r.has_notice == 0 && !strcmp(r.uri, "psgamehub:main?titleId=PPSA01234"));
    /* Play is only a notice's button: a game is started by app.launch. */
    assert(!strcmp(parse("{\"title_id\":\"PPSA01234\",\"target\":\"play\"}", &r), "bad_target"));
    assert(parse("{\"title_id\":\"PPSA01234\",\"target\":\"play\",\"notice\":\"Installed\",\"button\":\"Open\"}", &r) ==
           NULL);
    assert(r.has_notice == 1 && !strcmp(r.button, "Open") && !strcmp(r.uri, "psgm:play?id=PPSA01234"));
    assert(parse("{\"title_id\":\"PPSA01234\",\"target\":\"hub\",\"notice\":\"Installed\"}", &r) == NULL);
    assert(r.button[0] == '\0');
    assert(!strcmp(parse("{\"title_id\":\"PPSA01234\"}", &r), "bad_target"));
    assert(!strcmp(parse("{\"title_id\":\"PPSA01234\",\"target\":\"store\"}", &r), "bad_target"));
    assert(!strcmp(parse("{\"title_id\":\"../x\",\"target\":\"hub\"}", &r), "bad_title_id"));
    assert(!strcmp(parse("{\"target\":\"hub\"}", &r), "bad_title_id"));
    assert(!strcmp(parse("not json", &r), "bad_title_id"));
    assert(!strcmp(parse("{\"title_id\":\"PPSA01234\",\"target\":\"hub\",\"notice\":\"\"}", &r), "bad_notice"));
    assert(!strcmp(parse("{\"title_id\":\"PPSA01234\",\"target\":\"hub\",\"notice\":5}", &r), "bad_notice"));
    assert(!strcmp(parse("{\"title_id\":\"PPSA01234\",\"target\":\"hub\",\"button\":\"Open\"}", &r), "bad_notice"));
    printf("✓ app.link opens only the Game Hub now; Play only behind a notice's button\n");

    /* Time stamps. */
    launch_link_iso_time(iso, 1765311303, 42); /* 2025-12-09T20:15:03Z */
    assert(!strcmp(iso, "2025-12-09T20:15:03.042Z"));

    /* The notice with its button. */
    memset(&t, 0, sizeof t);
    t.message = "Installed: \"Game\"\n";
    t.sub = "PS5Upload";
    t.button = "Open";
    t.uri = "psgm:play?id=PPSA01234";
    t.icon = "/user/appmeta/PPSA01234/icon0.png";
    t.now_s = 1765311303;
    t.now_ms = 42;
    t.id = 123456789;
    assert(launch_link_toast_json(json, sizeof json, &t) > 0);
    assert(has(json, "\"viewTemplateType\":\"InteractiveToastTemplateB\""));
    assert(has(json, "\"actions\":[{\"actionName\":\"Open\",\"actionType\":\"DeepLink\",\"defaultFocus\":true,"
                     "\"parameters\":{\"actionUrl\":\"psgm:play?id=PPSA01234\"}}]"));
    assert(has(json, "\"message\":{\"body\":\"Installed: \\\"Game\\\"?\"}"));
    assert(has(json, "\"subMessage\":{\"body\":\"PS5Upload\"}"));
    assert(has(json, "\"icon\":{\"type\":\"Url\",\"parameters\":{\"url\":\"/user/appmeta/PPSA01234/icon0.png\"}}"));
    assert(has(json, "\"createdDateTime\":\"2025-12-09T20:15:03.042Z\""));
    assert(has(json, "\"expirationDateTime\":\"2025-12-09T20:15:33.042Z\""));
    assert(has(json, "\"localNotificationId\":\"123456789\""));
    /* Balanced braces and brackets outside strings: a well-formed object. */
    {
        int depth = 0, in_str = 0;
        for (const char *p = json; *p; p++) {
            if (in_str) {
                if (*p == '\\') p++;
                else if (*p == '"') in_str = 0;
                continue;
            }
            if (*p == '"') in_str = 1;
            else if (*p == '{' || *p == '[') depth++;
            else if (*p == '}' || *p == ']') assert(--depth >= 0);
        }
        assert(depth == 0 && !in_str);
    }

    /* Without a button: the plain template, no actions, the download icon when no file. */
    t.button = NULL;
    t.icon = NULL;
    t.sub = NULL;
    assert(launch_link_toast_json(json, sizeof json, &t) > 0);
    assert(has(json, "\"viewTemplateType\":\"ToastTemplateB\""));
    assert(!has(json, "actions") && !has(json, "subMessage") && !has(json, "\"type\":\"Url\""));
    assert(has(json, "\"viewData\":{\"icon\":{\"type\":\"Predefined\",\"parameters\":{\"icon\":\"download\"}}"));

    /* A button needs a link; a message is required; a short buffer refuses whole. */
    t.button = "Open";
    t.uri = NULL;
    assert(launch_link_toast_json(json, sizeof json, &t) == -1);
    t.uri = "psgm:play?id=PPSA01234";
    t.message = "";
    assert(launch_link_toast_json(json, sizeof json, &t) == -1);
    t.message = "Installed";
    assert(launch_link_toast_json(json, 100, &t) == -1 && json[0] == '\0');
    /* A long message is cut, never overflows. */
    {
        char longmsg[2000];
        memset(longmsg, 'x', sizeof longmsg - 1);
        longmsg[sizeof longmsg - 1] = '\0';
        t.message = longmsg;
        assert(launch_link_toast_json(json, sizeof json, &t) > 0);
        assert(strlen(json) < 2000);
    }
    printf("✓ the notice request: its button as a DeepLink action, escaped text, plain without one\n");
    return 0;
}
