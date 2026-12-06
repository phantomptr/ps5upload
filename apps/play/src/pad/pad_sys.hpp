// PS5Upload Play - the libScePad and user-service calls the controller thread (padio.cpp) makes.
// The same names and signatures on the PS5 and the PS4 (OpenOrbis PS4 Toolchain's libScePad and
// libSceUserService stubs export each of them). scePadSetVibrationMode is the PS5's only (the
// PS4 has no such export), so the PS5 build hands it to padio::open (src/ps5/sys.hpp).
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "../core/padmap.hpp"

#include <cstddef>
#include <cstdint>

extern "C"
{
    int sceKernelUsleep(std::uint32_t us);
    int sceUserServiceGetUserName(std::int32_t user, char *name, std::size_t size);
    int sceUserServiceGetLoginUserIdList(void *list);
    int scePadInit();
    int scePadOpen(std::int32_t user, std::int32_t type, std::int32_t index, const void *param);
    int scePadRead(std::int32_t handle, void *samples, std::int32_t count);
    int scePadSetVibration(std::int32_t handle, const void *vibration);
    int scePadSetLightBar(std::int32_t handle, const void *color);
    int scePadResetLightBar(std::int32_t handle);
    int scePadSetMotionSensorState(std::int32_t handle, bool enable);
    int scePadGetControllerInformation(std::int32_t handle, void *info);
    int scePadClose(std::int32_t handle);
}
