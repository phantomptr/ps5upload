// PS5Upload TorBox - host tests for the protocol core (make -C apps/torbox test).
// The answers below are the shapes the desktop engine's tests use, and the expected values are
// the ones those tests check, so a wrong parse shows up here as a different answer.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "../src/core/torbox.hpp"

#include <cstdio>
#include <string>

namespace
{
int failures = 0, checks = 0;

#define CHECK(cond)                                                                                \
    do                                                                                             \
    {                                                                                              \
        ++checks;                                                                                  \
        if (!(cond))                                                                               \
        {                                                                                          \
            ++failures;                                                                            \
            std::fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);                   \
        }                                                                                          \
    } while (0)

torbox::Answer answer(int status, const std::string &body)
{
    return torbox::Answer{status, body};
}

const std::string kOk = "{\"success\":true,\"error\":null,\"detail\":\"Found\",\"data\":";

// ---------- sign-in ----------

void verify_page_is_torbox_or_the_default()
{
    CHECK(torbox::trusted_verify_url("https://torbox.app/link?code=ABCD") == "https://torbox.app/link?code=ABCD");
    CHECK(torbox::trusted_verify_url("https://www.torbox.app/link") == "https://www.torbox.app/link");
    CHECK(torbox::trusted_verify_url("https://tor.box/link") == "https://tor.box/link");
    // Look-alikes and other schemes are not shown to the user.
    CHECK(torbox::trusted_verify_url("https://evil.example/link") == torbox::kSignInPage);
    CHECK(torbox::trusted_verify_url("https://torbox.app.evil.example/x") == torbox::kSignInPage);
    CHECK(torbox::trusted_verify_url("http://torbox.app/link") == torbox::kSignInPage);
    CHECK(torbox::trusted_verify_url("") == torbox::kSignInPage);
}

void device_code_parses_the_code_and_its_timing()
{
    auto code = torbox::parse_device_code(answer(200, kOk + "{\"device_code\":\"DEV-1\",\"code\":\"ABCD-1234\","
                                                    "\"verification_url_complete\":\"https://torbox.app/link?code=ABCD-1234\","
                                                    "\"expires_in\":900,\"interval\":7}}"));
    CHECK(code.has_value());
    CHECK(code->device_code == "DEV-1");
    CHECK(code->user_code == "ABCD-1234");
    CHECK(code->verify_url == "https://torbox.app/link?code=ABCD-1234");
    CHECK(code->expires_in == 900);
    CHECK(code->interval == 7);

    // TorBox names an untrusted page and omits the timing: the default page and defaults.
    auto other = torbox::parse_device_code(answer(200, kOk + "{\"device_code\":\"DEV-2\",\"code\":\"WXYZ-9999\","
                                                      "\"verification_url_complete\":\"https://evil.example/x\"}}"));
    CHECK(other.has_value());
    CHECK(other->verify_url == torbox::kSignInPage);
    CHECK(other->expires_in == 600);
    CHECK(other->interval == 5);
}

void device_code_refuses_an_answer_without_a_code()
{
    CHECK(!torbox::parse_device_code(answer(503, "{\"error\":\"down\"}")).has_value());
    CHECK(!torbox::parse_device_code(answer(200, kOk + "{\"code\":\"ABCD-1234\"}}")).has_value());
    CHECK(!torbox::parse_device_code(answer(200, "not json")).has_value());
}

void each_poll_answer_maps_to_the_state_the_screen_waits_on()
{
    auto pending = torbox::parse_poll(answer(200, "{\"success\":false,\"error\":\"DEVICE_CODE_NOT_USED\"}"));
    CHECK(pending.ok && pending.state == torbox::Poll::pending);

    auto slow = torbox::parse_poll(answer(429, "{\"error\":\"too many\"}"));
    CHECK(slow.ok && slow.state == torbox::Poll::slow_down);

    auto expired = torbox::parse_poll(answer(404, "{\"error\":\"ITEM_NOT_FOUND\"}"));
    CHECK(expired.ok && expired.state == torbox::Poll::expired);

    auto denied = torbox::parse_poll(answer(403, "{\"error\":\"ACCESS_DENIED\"}"));
    CHECK(denied.ok && denied.state == torbox::Poll::denied);

    auto string_key = torbox::parse_poll(answer(200, kOk + "\"KEY-SECRET\"}"));
    CHECK(string_key.ok && string_key.state == torbox::Poll::approved);
    CHECK(string_key.key == "KEY-SECRET");

    auto object_key = torbox::parse_poll(answer(200, kOk + "{\"api_key\":\"KEY-OBJECT\"}}"));
    CHECK(object_key.ok && object_key.state == torbox::Poll::approved);
    CHECK(object_key.key == "KEY-OBJECT");
}

void poll_stops_with_a_sentence_when_the_answer_is_not_a_state()
{
    auto no_key = torbox::parse_poll(answer(200, kOk + "{}}"));
    CHECK(!no_key.ok && no_key.error.find("holds no key") != std::string::npos);

    auto used = torbox::parse_poll(answer(400, "{\"error\":\"DEVICE_CODE_USED\"}"));
    CHECK(!used.ok && used.error.find("already used") != std::string::npos);

    auto busy = torbox::parse_poll(answer(500, "{\"error\":\"boom\"}"));
    CHECK(!busy.ok && busy.error == "TorBox is busy: try again");

    // A gateway page that is not JSON is a stop too, not a state.
    auto html = torbox::parse_poll(answer(502, "<!doctype html>"));
    CHECK(!html.ok);
}

// ---------- library ----------

void library_maps_each_item_and_its_files()
{
    const std::string body = kOk + "["
        "{\"id\":77,\"name\":\"Starfall\",\"size\":100,\"download_finished\":true,\"files\":["
        "{\"id\":3,\"name\":\"Starfall/UP0001.pkg\",\"short_name\":\"UP0001.pkg\",\"size\":60},"
        "{\"id\":4,\"name\":\"Starfall/extras/readme.txt\",\"size\":1}]},"
        "{\"id\":78,\"name\":\"Still downloading\",\"download_finished\":false,\"files\":[]},"
        "{\"name\":\"no id\",\"download_finished\":true,\"files\":[]}]}";
    std::vector<torbox::Item> items;
    std::string error;
    CHECK(torbox::parse_library(answer(200, body), items, error));
    CHECK(items.size() == 2); // the entry without an id is dropped
    if (items.size() == 2)
    {
        CHECK(items[0].id == 77);
        CHECK(items[0].name == "Starfall");
        CHECK(items[0].size == 100);
        CHECK(items[0].finished);
        CHECK(items[0].files.size() == 2);
        if (items[0].files.size() == 2)
        {
            CHECK(items[0].files[0].id == 3);
            CHECK(items[0].files[0].name == "UP0001.pkg"); // the short name wins
            CHECK(items[0].files[0].size == 60);
            CHECK(items[0].files[1].name == "readme.txt"); // no short name: the last part of the path
        }
        CHECK(items[1].id == 78);
        CHECK(!items[1].finished);
        CHECK(items[1].size == 0);
        CHECK(items[1].files.empty());
    }
}

void library_refusals_say_why()
{
    std::vector<torbox::Item> items;
    std::string error;
    CHECK(!torbox::parse_library(answer(401, "{\"error\":\"AUTH_ERROR\",\"detail\":\"bad token\"}"), items, error));
    CHECK(error.rfind("TorBox rejected the saved key", 0) == 0);

    CHECK(!torbox::parse_library(answer(200, kOk + "{\"not\":\"a list\"}}"), items, error));
    CHECK(error == "TorBox sent a library that is not a list");
}

// ---------- links ----------

void link_is_only_a_plain_web_address()
{
    std::string url, error;
    CHECK(torbox::parse_link(answer(200, kOk + "\"https://cdn.example.net/UP0001.pkg?sig=abc\"}"), url, error));
    CHECK(url == "https://cdn.example.net/UP0001.pkg?sig=abc");

    CHECK(!torbox::parse_link(answer(200, kOk + "\"ftp://example.net/file.pkg\"}"), url, error));
    CHECK(!torbox::parse_link(answer(200, kOk + "{\"url\":\"https://example.net/x\"}}"), url, error));
    CHECK(!torbox::parse_link(answer(200, kOk + "\"https://example.net/a b\"}"), url, error));
    CHECK(!torbox::parse_link(answer(200, kOk + "\"https://example.net/x#frag\"}"), url, error));
    CHECK(error == "TorBox did not give a link for that file.");
}

void only_the_three_library_kinds_exist()
{
    const torbox::Kind *torrents = torbox::kind_for("torrents");
    CHECK(torrents && std::string(torrents->id_name) == "torrent_id");
    const torbox::Kind *web = torbox::kind_for("webdl");
    CHECK(web && std::string(web->id_name) == "web_id");
    const torbox::Kind *usenet = torbox::kind_for("usenet");
    CHECK(usenet && std::string(usenet->id_name) == "usenet_id");
    CHECK(torbox::kind_for("rd") == nullptr);
    CHECK(torbox::kind_for("torrents/../user/me") == nullptr);
}

void only_packages_install()
{
    CHECK(torbox::is_package("UP0001.pkg"));
    CHECK(torbox::is_package("Game.PKG"));
    CHECK(!torbox::is_package("game.zip"));
    CHECK(!torbox::is_package("pkg.txt"));
    CHECK(!torbox::is_package("notes.pkg.zip"));
}

void failures_say_what_to_do_next()
{
    CHECK(torbox::failure_message(answer(0, "")) == "could not reach TorBox (check the PS5's internet connection)");
    CHECK(torbox::failure_message(answer(404, "{}")) == "TorBox has no such item.");
    CHECK(torbox::failure_message(answer(429, "{}")) == "TorBox is busy: try again in a minute.");
    CHECK(torbox::failure_message(answer(502, "{\"detail\":\"upstream\"}")) == "TorBox answered HTTP 502: upstream");
    CHECK(torbox::failure_message(answer(500, "")) == "TorBox answered HTTP 500.");
}

} // namespace

int main()
{
    verify_page_is_torbox_or_the_default();
    device_code_parses_the_code_and_its_timing();
    device_code_refuses_an_answer_without_a_code();
    each_poll_answer_maps_to_the_state_the_screen_waits_on();
    poll_stops_with_a_sentence_when_the_answer_is_not_a_state();
    library_maps_each_item_and_its_files();
    library_refusals_say_why();
    link_is_only_a_plain_web_address();
    only_the_three_library_kinds_exist();
    only_packages_install();
    failures_say_what_to_do_next();
    std::printf("torbox core: %d checks, %d failures\n", checks, failures);
    return failures == 0 ? 0 : 1;
}
